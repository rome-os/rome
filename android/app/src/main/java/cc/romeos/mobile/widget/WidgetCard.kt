package cc.romeos.mobile.widget

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import cc.romeos.mobile.R
import cc.romeos.mobile.chat.CardReply
import cc.romeos.mobile.ui.LocalStatusColors
import cc.romeos.mobile.ui.surfaceColors
import coil3.compose.AsyncImage
import com.mikepenz.markdown.m3.Markdown
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * Draws a card described as data with Material 3 components. A press fires the button's
 * event through `onEvent`, which goes to core; the card locks once core says the press
 * answered the agent, opens a link core returns, and shows a refusal under the card.
 * `bind` fills the data model from the app's API (`read`) each time the card shows and
 * after each press on a card the agent does not wait on. `progress` says under the card what
 * a press is waiting for.
 */
@Composable
fun WidgetCard(
    ui: JsonObject,
    bind: Map<String, String>,
    waits: Boolean,
    onEvent: suspend (name: String, context: JsonObject?) -> CardReply,
    read: suspend (path: String) -> JsonElement?,
    modifier: Modifier = Modifier,
    answer: JsonElement? = null,
    progress: String? = null,
) {
    val model = remember(ui) { WidgetModel(ui) }
    // Saved, not only remembered: the list drops a row that scrolls far off screen, and the
    // guardian's half-made answer must be there when it comes back.
    var data by rememberSaveable(ui, stateSaver = WidgetModel.Saver) { mutableStateOf<JsonElement>(model.initialData) }
    var locked by rememberSaveable(ui) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var reads by remember { mutableIntStateOf(0) }
    LaunchedEffect(ui, reads) {
        for ((pointer, path) in bind) {
            if (!WidgetModel.isAppPath(path)) continue
            read(path)?.let { data = WidgetModel.set(data, pointer, it) }
        }
    }
    val scope = rememberCoroutineScope()
    val open = openLink()
    val connectDevice = LocalDeviceConnect.current
    val failed = stringResource(R.string.card_press_failed)
    val context = Draw(
        model = model,
        data = data,
        host = hostStrings(),
        enabled = answer == null && !busy && !locked,
        write = { pointer, value -> data = WidgetModel.set(data, pointer, value) },
        fire = { name, eventContext ->
            busy = true
            error = null
            scope.launch {
                var reply = onEvent(name, eventContext)
                busy = false
                // A device connection's link is this app's own sheet, not a page. Its card stays
                // usable meanwhile, and once connected checks: core reads the phone's report.
                val connected = reply.open?.let { connectDevice(it) }
                if (connected != null) {
                    if (!connected || busy || locked) return@launch
                    busy = true
                    reply = onEvent("check", eventContext)
                    busy = false
                }
                when {
                    !reply.ok -> error = reply.error ?: failed
                    // Only an answer ends the card: a link (Connect) leaves it open for its next press.
                    reply.answered -> locked = true
                    else -> {
                        reply.open?.let(open)
                        if (!waits) reads++
                    }
                }
            }
        },
    )
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        context.Component("root", null)
        if (answer != null) {
            val result = answer as? JsonObject
            val label = when {
                result?.get("dismissed") == JsonPrimitive(true) -> R.string.dismissed
                result?.s("status") == "connected" -> R.string.connection_connected
                else -> R.string.answered
            }
            Text(stringResource(label), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else if (progress != null) {
            Text(progress, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
        }
    }
}

/**
 * Connects this phone for a card whose link names one of its connections (`/connections/device/…`):
 * whether the guardian did. Null for any other link, which opens as a page. The app sets it.
 */
val LocalDeviceConnect = staticCompositionLocalOf<suspend (link: String) -> Boolean?> { { null } }

/** What drawing one card needs: its components, its data, and what a press does. */
private class Draw(
    val model: WidgetModel,
    val data: JsonElement,
    val host: Map<String, String>,
    val enabled: Boolean,
    val write: (String, JsonElement) -> Unit,
    val fire: (String, JsonObject?) -> Unit,
) {
    private val textData = WidgetModel.withRomeWords(data, host)

    @Composable
    fun Component(id: String, scope: String?) {
        val c = model.components[id] ?: return
        when (c.s("component")) {
            "Text" -> TextComponent(c, scope)
            "Markdown" -> str(c["text"], scope)?.let { Markdown(content = it) }
            "Stat" -> Stat(c, scope)
            "Chart" -> Chart(c, scope)
            "Progress" -> Progress(c, scope)
            "Image" -> ImageComponent(c, scope)
            "Row" -> RowComponent(c, scope)
            "Column" -> Column(verticalArrangement = Arrangement.spacedBy(12.dp), horizontalAlignment = horizontal(c.s("align"))) {
                Children(c, scope)
            }
            "List" -> ListComponent(c, scope)
            "Button" -> ButtonComponent(c, scope)
            "ChoicePicker" -> ChoicePicker(c, scope)
            "TextField" -> TextFieldComponent(c, scope)
        }
    }

    /** Fixed child ids, or one child per element of the array at `path`, each read against its element. */
    @Composable
    fun Children(c: JsonObject, scope: String?) {
        for ((child, childScope) in children(c, scope)) Component(child, childScope)
    }

    fun children(c: JsonObject, scope: String?): List<Pair<String, String?>> = when (val ch = c["children"]) {
        is JsonArray -> ch.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.let { id -> id to scope } }
        is JsonObject -> {
            val template = ch.s("componentId")
            val path = ch.s("path")?.let { WidgetModel.absolute(it, scope) }
            val items = path?.let { WidgetModel.get(data, it) } as? JsonArray
            if (template == null || path == null || items == null) emptyList() else items.indices.map { template to "$path/$it" }
        }
        else -> emptyList()
    }

    fun str(value: JsonElement?, scope: String?): String? =
        WidgetModel.string(value, textData, scope) { host[it].orEmpty() }

    @Composable
    fun TextComponent(c: JsonObject, scope: String?) {
        val text = str(c["text"], scope) ?: return
        val style = when (c.s("variant")) {
            "h1" -> MaterialTheme.typography.headlineMedium
            "h2" -> MaterialTheme.typography.headlineSmall
            "h3" -> MaterialTheme.typography.titleLarge
            "h4" -> MaterialTheme.typography.titleMedium
            "h5" -> MaterialTheme.typography.titleSmall
            "caption" -> MaterialTheme.typography.bodySmall
            else -> MaterialTheme.typography.bodyMedium
        }
        // The card's own color, or, for a button's label, the button's.
        val color = if (c.s("variant") == "caption") MaterialTheme.colorScheme.onSurfaceVariant else LocalContentColor.current
        val href = c.s("href")?.takeIf(WidgetModel::isHref)
        val open = openLink()
        val line = @Composable {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = if (href != null) Modifier.clickable { open(href) } else Modifier,
            ) {
                c.s("icon")?.let { Glyph(it) }
                Text(
                    text,
                    style = style,
                    color = if (href != null) MaterialTheme.colorScheme.tertiary else color,
                    fontWeight = if (c.s("variant")?.startsWith("h") == true) FontWeight.SemiBold else null,
                )
            }
        }
        when (val tone = c.s("tone")) {
            null -> line()
            else -> Surface(
                color = toneFill(tone),
                contentColor = MaterialTheme.colorScheme.onSurface,
                shape = RoundedCornerShape(12.dp),
            ) {
                Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Glyph(if (tone == "warning") "alert" else if (tone == "success") "check" else "info")
                    Text(text, style = style)
                }
            }
        }
    }

    @Composable
    fun Stat(c: JsonObject, scope: String?) {
        val value = c["value"]
        val number = WidgetModel.number(value, data, scope)
        val shown = str(value, scope) ?: return
        Column(Modifier.padding(vertical = 2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                c.s("icon")?.let { Glyph(it) }
                Text(str(c["label"], scope).orEmpty(), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(verticalAlignment = Alignment.Bottom) {
                Text(shown, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                str(c["unit"], scope)?.let {
                    Spacer(Modifier.width(4.dp))
                    Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 3.dp))
                }
            }
            val range = c["range"] as? JsonObject
            val low = (range?.get("low") as? JsonPrimitive)?.doubleOrNull
            val high = (range?.get("high") as? JsonPrimitive)?.doubleOrNull
            if (low != null && high != null) {
                val verdict = number?.let { if (it < low) R.string.stat_low else if (it > high) R.string.stat_high else R.string.stat_normal }
                val usual = stringResource(R.string.stat_usual, "${WidgetModel.display(JsonPrimitive(low))}–${WidgetModel.display(JsonPrimitive(high))}")
                Row {
                    Text(usual, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (verdict != null) {
                        Text(
                            " · " + stringResource(verdict),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (verdict == R.string.stat_normal) LocalStatusColors.current.success else LocalStatusColors.current.warningText,
                        )
                    }
                }
            }
            str(c["caption"], scope)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }

    @Composable
    fun Chart(c: JsonObject, scope: String?) {
        val points = (c["points"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.take(14)
        val values = points.map { (it["value"] as? JsonPrimitive)?.doubleOrNull ?: 0.0 }
        val max = values.maxOrNull()?.takeIf { it > 0 } ?: 1.0
        val unit = str(c["unit"], scope)
        Column {
            Row(Modifier.fillMaxWidth().height(120.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Bottom) {
                points.forEachIndexed { i, p ->
                    val color = when (p.s("highlight")) {
                        "accent" -> MaterialTheme.colorScheme.primary
                        "warning" -> LocalStatusColors.current.warning
                        else -> surfaceColors().chartBar
                    }
                    Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Bottom) {
                        Text(WidgetModel.display(JsonPrimitive(values[i])).orEmpty(), style = MaterialTheme.typography.labelSmall, maxLines = 1)
                        Box(
                            Modifier.fillMaxWidth().height((96 * values[i] / max).dp.coerceAtLeast(2.dp))
                                .clip(RoundedCornerShape(topStart = 4.dp, topEnd = 4.dp)).background(color),
                        )
                    }
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                points.forEach { p ->
                    Text(p.s("label").orEmpty(), style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Clip, modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            val caption = listOfNotNull(str(c["caption"], scope), unit?.let { "($it)" }).joinToString(" ")
            if (caption.isNotEmpty()) Text(caption, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }

    @Composable
    fun Progress(c: JsonObject, scope: String?) {
        val value = WidgetModel.number(c["value"], data, scope) ?: return
        val max = WidgetModel.number(c["max"], data, scope)?.takeIf { it > 0 } ?: 1.0
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            str(c["label"], scope)?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
            LinearProgressIndicator(progress = { (value / max).toFloat().coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
        }
    }

    @Composable
    fun ImageComponent(c: JsonObject, scope: String?) {
        // Only https: an image never reads the instance with the guardian's session.
        val url = str(c["url"], scope)?.takeIf { it.startsWith("https://") } ?: return
        val size = when (c.s("variant")) {
            "icon" -> Modifier.size(24.dp)
            "avatar" -> Modifier.size(40.dp).clip(CircleShape)
            "smallFeature" -> Modifier.size(80.dp)
            "mediumFeature" -> Modifier.fillMaxWidth().height(140.dp)
            "header" -> Modifier.fillMaxWidth().height(120.dp)
            else -> Modifier.fillMaxWidth().height(200.dp)
        }
        AsyncImage(
            model = url,
            contentDescription = str(c["description"], scope),
            contentScale = if (c.s("fit") == "contain") ContentScale.Fit else ContentScale.Crop,
            modifier = size.clip(RoundedCornerShape(12.dp)),
        )
    }

    @OptIn(ExperimentalLayoutApi::class)
    @Composable
    fun RowComponent(c: JsonObject, scope: String?) {
        val kids = children(c, scope)
        val href = c.s("href")?.takeIf(WidgetModel::isHref)
        val open = openLink()
        // A row of stats lays out as an even two-column grid.
        if (kids.isNotEmpty() && kids.all { model.components[it.first]?.s("component") == "Stat" }) {
            FlowRow(Modifier.fillMaxWidth(), maxItemsInEachRow = 2, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                for ((child, childScope) in kids) Box(Modifier.weight(1f)) { Component(child, childScope) }
                if (kids.size % 2 == 1) Spacer(Modifier.weight(1f))
            }
            return
        }
        Row(
            modifier = Modifier.fillMaxWidth().then(if (href != null) Modifier.clickable { open(href) } else Modifier),
            horizontalArrangement = when (c.s("justify")) {
                "end" -> Arrangement.spacedBy(8.dp, Alignment.End)
                "center" -> Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)
                "spaceBetween" -> Arrangement.SpaceBetween
                "spaceAround" -> Arrangement.SpaceAround
                "spaceEvenly" -> Arrangement.SpaceEvenly
                else -> Arrangement.spacedBy(8.dp)
            },
            verticalAlignment = when (c.s("align")) {
                "start" -> Alignment.Top
                "end" -> Alignment.Bottom
                else -> Alignment.CenterVertically
            },
        ) {
            c.s("icon")?.let { Glyph(it) }
            for ((child, childScope) in kids) Component(child, childScope)
        }
    }

    @Composable
    fun ListComponent(c: JsonObject, scope: String?) {
        val kids = children(c, scope)
        if (c.s("direction") == "horizontal") {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                for ((child, childScope) in kids) Component(child, childScope)
            }
            return
        }
        Column {
            kids.forEachIndexed { i, (child, childScope) ->
                if (i > 0) HorizontalDivider(Modifier.padding(vertical = 8.dp), color = surfaceColors().hair)
                Component(child, childScope)
            }
        }
    }

    @Composable
    fun ButtonComponent(c: JsonObject, scope: String?) {
        val event = (c["action"] as? JsonObject)?.get("event") as? JsonObject ?: return
        val name = event.s("name") ?: return
        val ok = enabled && WidgetModel.passes(c["checks"], data, scope)
        val press = { fire(name, WidgetModel.context(event["context"], data, scope)) }
        val label = @Composable { c.s("child")?.let { Component(it, scope) } }
        val quiet = MaterialTheme.colorScheme.onSurface
        when (c.s("variant")) {
            "primary" -> Button(onClick = press, enabled = ok) { label() }
            "borderless" -> TextButton(onClick = press, enabled = ok, colors = ButtonDefaults.textButtonColors(contentColor = quiet)) { label() }
            else -> OutlinedButton(onClick = press, enabled = ok, colors = ButtonDefaults.outlinedButtonColors(contentColor = quiet)) { label() }
        }
    }

    @Composable
    fun ChoicePicker(c: JsonObject, scope: String?) {
        val pointer = WidgetModel.pathOf(c["value"])?.let { WidgetModel.absolute(it, scope) } ?: return
        val clears = WidgetModel.pathOf(c["clears"])?.let { WidgetModel.absolute(it, scope) }
        val multi = c.s("variant") == "multipleSelection"
        val picked = (WidgetModel.get(data, pointer) as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        Column {
            str(c["label"], scope)?.let { Text(it, style = MaterialTheme.typography.labelLarge) }
            for (option in (c["options"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }) {
                val value = option.s("value") ?: continue
                val on = value in picked
                val pick = {
                    val next = if (multi) (if (on) picked - value else picked + value) else listOf(value)
                    write(pointer, JsonArray(next.map(::JsonPrimitive)))
                    if (clears != null) write(clears, JsonPrimitive(""))
                }
                val rowModifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).let {
                    if (multi) it.toggleable(on, enabled = enabled, role = Role.Checkbox) { pick() }
                    else it.selectable(on, enabled = enabled, role = Role.RadioButton) { pick() }
                }
                Row(rowModifier.padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (multi) Checkbox(checked = on, onCheckedChange = null, enabled = enabled)
                    else RadioButton(selected = on, onClick = null, enabled = enabled)
                    Spacer(Modifier.width(8.dp))
                    Column {
                        Text(str(option["label"], scope) ?: value, style = MaterialTheme.typography.bodyLarge)
                        str(option["description"], scope)?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
            }
        }
    }

    @Composable
    fun TextFieldComponent(c: JsonObject, scope: String?) {
        val pointer = WidgetModel.pathOf(c["value"])?.let { WidgetModel.absolute(it, scope) } ?: return
        val clears = WidgetModel.pathOf(c["clears"])?.let { WidgetModel.absolute(it, scope) }
        val text = (WidgetModel.get(data, pointer) as? JsonPrimitive)?.contentOrNull.orEmpty()
        val long = c.s("variant") == "longText"
        OutlinedTextField(
            value = text,
            onValueChange = {
                write(pointer, JsonPrimitive(it))
                if (clears != null && it.isNotEmpty()) write(clears, JsonArray(emptyList()))
            },
            enabled = enabled,
            placeholder = str(c["placeholder"], scope)?.let { { Text(it) } },
            minLines = if (long) 3 else 1,
            maxLines = if (long) 8 else 1,
            singleLine = !long,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

private fun JsonObject.s(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull

private fun horizontal(align: String?): Alignment.Horizontal = when (align) {
    "center" -> Alignment.CenterHorizontally
    "end" -> Alignment.End
    else -> Alignment.Start
}

@Composable
private fun toneFill(tone: String): Color = when (tone) {
    "warning" -> LocalStatusColors.current.warnSoft
    "success" -> LocalStatusColors.current.successSoft
    else -> LocalStatusColors.current.runningSoft
}

/** The glyph for an icon a card names. */
@Composable
private fun Glyph(name: String) {
    val glyph = when (name) {
        "moon" -> "🌙"
        "heart" -> "❤️"
        "steps" -> "👣"
        "flame" -> "🔥"
        "run" -> "🏃"
        "map-pin" -> "📍"
        "clock" -> "🕒"
        "calendar" -> "📅"
        "alert" -> "⚠️"
        "check" -> "✅"
        else -> "ℹ️"
    }
    Text(glyph, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(end = 6.dp))
}

@Composable
private fun openLink(): (String) -> Unit {
    val context = LocalContext.current
    return { href -> runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, href.toUri())) } }
}

/** Rome's own strings for both `{ string }` and `/romeStrings` paths. */
@Composable
private fun hostStrings(): Map<String, String> = mapOf(
    "send" to stringResource(R.string.send),
    "dismiss" to stringResource(R.string.dismiss),
    "typeOwn" to stringResource(R.string.type_own),
    "addOwn" to stringResource(R.string.add_own),
    "typeAnswer" to stringResource(R.string.type_answer),
    "optional" to stringResource(R.string.optional),
    "connect" to stringResource(R.string.connect),
    "notNow" to stringResource(R.string.not_now),
    "deviceConnectNote" to stringResource(R.string.device_connect_note),
    "shareLocationTitle" to stringResource(R.string.share_location_title),
    "share" to stringResource(R.string.share_location),
)
