package cc.romeos.mobile.chat

import cc.romeos.mobile.net.ChatMessage
import cc.romeos.mobile.net.LiveEvent
import cc.romeos.mobile.net.ThreadPage

/** How the first read of a reply chain stands: under way, or failed with Retry. Null once it came. */
enum class ThreadRead { Loading, Failed }

/** What the reply chain in focus shows over the chat (docs/domains/chats.md#chat-thread). */
data class ThreadView(
    /** The message whose quote was tapped. */
    val anchor: String,
    /** The row that was tapped, which stays where it was on screen. */
    val row: String,
    val rows: List<Row>,
    val read: ThreadRead?,
    val hasOlder: Boolean,
    val hasNewer: Boolean,
)

/**
 * A server-ordered window of one reply chain, as ios/Rome/Features/Chat/ThreadFocus.swift
 * holds it. The chat owns its live events and read mark; this window only follows them.
 */
class ThreadFocus(
    val anchor: String,
    /** The message the tapped quote quotes: where a server without chains goes instead. */
    val original: String,
    root: String,
    val row: String,
    held: List<ChatMessage>,
) {
    enum class Side { Before, After }

    var root: String = root
        private set
    var messages: List<ChatMessage> = held
        private set
    var hasOlder = true
        private set
    var hasNewer = true
        private set
    var read: ThreadRead? = ThreadRead.Loading
        private set
    var loading = false
    /** A read after the last confirmed message waits for the read under way. */
    var reconcilePending = false
    /** Live changes while the first read is under way: they win over its older copy. */
    private val updates = mutableListOf<LiveEvent.MessageInsert>()
    private var fetchedThrough: String? = held.lastOrNull { !it.isTrace }?.id

    /** The chat's messages of the chain, with their turns' traces, shown before the read comes. */
    companion object {
        fun memory(messages: List<ChatMessage>, root: String, anchor: String): List<ChatMessage> {
            val said = messages.filter { !it.isTrace && (it.chatThreadId == root || it.id == root || it.id == anchor) }
            val turns = said.mapNotNull { it.turnId }.toSet()
            val ids = said.map { it.id }.toSet()
            return messages.filter { if (it.isTrace) it.turnId in turns else it.id in ids }
        }
    }

    /** The first read came: it fills the window around what is held, and live changes made meanwhile win. */
    fun hydrate(page: ThreadPage) {
        val ids = page.messages.map { it.id }.toSet()
        val heldIds = messages.map { it.id }.toSet()
        val shared = page.messages.firstOrNull { !it.isTrace && it.id in heldIds }
        val split = shared?.let { s -> messages.indexOfFirst { it.id == s.id } } ?: 0
        val merged = (messages.subList(0, split).filter { it.id !in ids } + page.messages + messages.subList(split, messages.size).filter { it.id !in ids }).toMutableList()
        for ((message, rewritten) in updates) {
            val at = merged.indexOfFirst { it.id == message.id }
            if (at >= 0) {
                merged[at] = if (rewritten) message.keepingMetadata(merged[at]) else message
            } else if (!rewritten && !page.hasNewer) {
                merged += message
            }
        }
        root = page.messages.firstOrNull { it.id == anchor }?.chatThreadId ?: root
        hasOlder = page.hasOlder
        hasNewer = page.hasNewer
        fetchedThrough = page.messages.lastOrNull { !it.isTrace }?.id
        read = null
        updates.clear()
        messages = merged
    }

    fun failed() {
        read = ThreadRead.Failed
    }

    /** Retry's read is newer than the live changes already drawn; only those not drawn wait for it. */
    fun retry() {
        read = ThreadRead.Loading
        val shown = messages.map { it.id }.toSet()
        updates.removeAll { it.rewritten || it.message.id in shown }
    }

    /** What a send in the chain answers when no reply is picked: its last message with words in it. */
    val reply: ChatMessage?
        get() = messages.lastOrNull { message -> !message.isTrace && Part.parse(message.content).any { it is Part.Text && it.text.isNotBlank() } }

    /** Where the next page of `side` starts; null when there is none to read. */
    fun cursor(side: Side, reconcile: Boolean = false): String? {
        if (!reconcile && !(if (side == Side.Before) hasOlder else hasNewer)) return null
        val said = messages.filter { !it.isTrace }
        return if (reconcile) fetchedThrough else if (side == Side.Before) said.firstOrNull()?.id else said.lastOrNull()?.id
    }

    /** A page read before or after `cursor`. A trace on both pages takes the newer page's place. */
    fun take(side: Side, cursor: String, page: ThreadPage) {
        val ids = page.messages.map { it.id }.toSet()
        if (side == Side.Before) {
            messages = page.messages + messages.filter { it.id !in ids }
            hasOlder = page.hasOlder
        } else {
            val split = messages.indexOfFirst { it.id == cursor }.let { if (it < 0) messages.size else it + 1 }
            messages = messages.subList(0, split).filter { it.id !in ids } + page.messages + messages.subList(split, messages.size).filter { it.id !in ids }
            fetchedThrough = page.messages.lastOrNull { !it.isTrace }?.id ?: fetchedThrough
            hasNewer = page.hasNewer
        }
    }

    /**
     * A live message: replaces the held copy, or joins the chain's end while the window holds
     * that end. Says whether the window changed.
     */
    fun receive(message: ChatMessage, rewritten: Boolean = false): Boolean {
        val traceOfChain = message.isTrace && message.turnId != null && messages.any { it.turnId == message.turnId }
        val index = messages.indexOfFirst { it.id == message.id }
        // Rewrites carry no chain ID. The first page tells us which ones belong here.
        if (rewritten && index < 0) {
            if (read != null) remember(message, rewritten = true)
            return false
        }
        if (index < 0 && message.chatThreadId != root && !traceOfChain) return false
        val next = if (rewritten) message.keepingMetadata(messages[index]) else message
        if (read != null) remember(next, rewritten)
        if (index >= 0) {
            if (messages[index] == next) return false
            messages = messages.toMutableList().also { it[index] = next }
            return true
        }
        if (read != null || hasNewer) return false
        messages = messages + message
        return true
    }

    private fun remember(message: ChatMessage, rewritten: Boolean) {
        // A new arrival edited before the page comes back still belongs at the end.
        val at = updates.indexOfFirst { it.message.id == message.id }
        if (at >= 0) {
            val prior = updates[at]
            updates[at] = prior.copy(message = if (rewritten) message.keepingMetadata(prior.message) else message)
        } else if (!rewritten || read == ThreadRead.Loading) {
            updates += LiveEvent.MessageInsert(message, rewritten)
        }
    }

    /**
     * The chat's messages changed from `old`. Only copies that changed pass to the chain: one
     * the chat holds unchanged can be older than the chain's own read. Says whether the window changed.
     */
    fun updateHeld(chat: List<ChatMessage>, old: List<ChatMessage>?): Boolean {
        var changed = false
        if (read != null) {
            for (message in memory(chat, root, anchor)) if (messages.firstOrNull { it.id == message.id } != message) changed = receive(message) || changed
        }
        val before = old?.associateBy { it.id }
        val byId = chat.filter { before == null || before[it.id] != it }.associateBy { it.id }
        val next = messages.map { byId[it.id] ?: it }
        if (next != messages) {
            messages = next
            changed = true
        }
        return changed
    }

    /**
     * The chat read its newest page, which can hold the guardian's own send, never announced
     * live. Only appends beyond a message both hold, never across a gap. True when a read
     * after the last confirmed message is needed instead.
     */
    fun catchUp(page: List<ChatMessage>): Boolean {
        updateHeld(page, null)
        if (read != null) {
            reconcilePending = true
            return false
        }
        if (hasNewer) return false
        val last = messages.lastOrNull { !it.isTrace } ?: return false
        val known = messages.map { it.id }.toSet()
        val unknown = page.indices.filter { page[it].chatThreadId == root && page[it].id !in known }
        val at = page.indexOfFirst { it.id == last.id }
        // An old chain can be missing from the newest page, and a live answer can come before the
        // page that brings the guardian's send: read on from the last confirmed message instead.
        if (unknown.isNotEmpty() && (at < 0 || unknown.any { it <= at })) return true
        if (at >= 0) for (message in page.drop(at + 1)) receive(message)
        return false
    }
}
