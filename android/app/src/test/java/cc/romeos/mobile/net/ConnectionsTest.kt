package cc.romeos.mobile.net

import cc.romeos.mobile.net.ConnectionStatus.BrokenReason
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionsTest {
    private fun json(text: String) = RomeJson.parseToJsonElement(text)

    @Test fun aKindReadsItsAccountsStatusAndActions() {
        val kinds = ConnectionKind.list(
            json(
                """{"kinds":[{"kind":"telegram","name":"Telegram bot","icon":{"url":"/service-icons/tg.png","darkUrl":null},"origin":"rome",
                "status":{"state":"working"},"connect":{"start":"/api/connections/telegram/start"},
                "accounts":[{"id":"c1","handle":"@a_bot","status":{"state":"working"},"checking":true},{"id":"c2","name":"Family","status":{"state":"broken","reason":"access-refused"},"reconnect":{"start":"/api/connections/c2/start"}}]},
                {"kind":"composio:notion","name":"Notion","origin":"composio","connect":{"unavailable":"Sign in to Composio first."},"accounts":[]},
                {"name":"no kind"}]}""",
            ),
        )!!
        assertEquals(2, kinds.size)
        val tg = kinds[0]
        assertEquals("/service-icons/tg.png", tg.iconUrl)
        assertNull(tg.iconDarkUrl)
        assertEquals(ConnectAction.Start("/api/connections/telegram/start"), tg.connect)
        assertEquals("@a_bot", tg.accounts[0].label)
        assertTrue(tg.accounts[0].checking)
        assertEquals("Family", tg.accounts[1].label)
        assertEquals(ConnectionStatus.Broken(BrokenReason.AccessRefused), tg.accounts[1].status)
        assertEquals(ConnectAction.Start("/api/connections/c2/start"), tg.accounts[1].reconnect)
        assertTrue(kinds[1].composio)
        assertEquals(ConnectAction.Unavailable("Sign in to Composio first."), kinds[1].connect)
        assertFalse(kinds[1].addable)
    }

    @Test fun aKindSaysWhatItDoesAsTheInstanceWroteIt() {
        val kinds = ConnectionKind.list(
            json(
                """{"kinds":[{"kind":"telegram","name":"Telegram","about":{"lines":["Reply when people message this account","Start a task"],"note":"Disconnect anytime."},
                "accounts":[{"id":"c1","handle":"@bot","status":{"state":"working"},"about":{"lines":["Reply when people message @bot"]}}]},
                {"kind":"github","name":"GitHub","about":{"lines":[]},"accounts":[]}]}""",
            ),
        )!!
        assertEquals(ConnectionAbout(listOf("Reply when people message this account", "Start a task"), "Disconnect anytime."), kinds[0].about)
        assertEquals(listOf("Reply when people message @bot"), kinds[0].accounts[0].about?.lines)
        assertNull(kinds[1].about)
    }

    @Test fun aStateThisAppDoesNotKnowStillNeedsTheGuardian() {
        assertEquals(ConnectionStatus.Unknown, ConnectionStatus.of(json("""{"state":"paused-by-platform"}""")))
        assertNull(ConnectionStatus.of(json("null")))
        fun broken(reason: String) = ConnectionStatus.of(json("""{"state":"broken"$reason}"""))
        assertEquals(ConnectionStatus.Broken(BrokenReason.AccountUnknown), broken(""","reason":"account-unknown""""))
        assertEquals(ConnectionStatus.Broken(BrokenReason.PermissionMissing), broken(""","reason":"permission-missing""""))
        // A reason this app does not know, and an older instance that gives none.
        assertEquals(ConnectionStatus.Broken(), broken(""","reason":"paused""""))
        assertEquals(ConnectionStatus.Broken(), broken(""))
        val setup = ConnectionStatus.of(json("""{"state":"needs-setup","settings":[{"id":"github-app.permissions.personal","params":{"login":"ray"},"text":"Approve","url":"https://github.com/settings"},{"text":"no id"}]}"""))
        assertEquals(
            ConnectionStatus.NeedsSetup(listOf(ConnectionStatus.NeededSetting("github-app.permissions.personal", mapOf("login" to "ray"), "Approve", "https://github.com/settings"))),
            setup,
        )
    }

    @Test fun aSetupsStateSaysWhatComesNext() {
        assertEquals(SetupStep.OpenPage("https://x.example/auth"), SetupStep.of(json("""{"status":"awaiting-redirect","url":"https://x.example/auth"}""")))
        assertEquals(SetupStep.Wait, SetupStep.of(json("""{"status":"presenting","view":{"progress":true}}""")))
        assertEquals(SetupStep.OpenPage("https://slack.com/install"), SetupStep.of(json("""{"status":"presenting","view":{"progress":true,"links":[{"url":"https://slack.com/install"}]}}""")))
        assertEquals(SetupStep.OnTheWeb, SetupStep.of(json("""{"status":"presenting","view":{"progress":true,"qr":"data"}}""")))
        assertEquals(SetupStep.OnTheWeb, SetupStep.of(json("""{"status":"awaiting-input"}""")))
        assertEquals(SetupStep.Done("c9", "c1"), SetupStep.of(json("""{"status":"done","grant":{"connectionId":"c9","ended":"c1"}}""")))
        assertEquals(SetupStep.Done("c9", null, "c1"), SetupStep.of(json("""{"status":"done","grant":{"connectionId":"c9","insteadOf":"c1"}}""")))
        assertEquals(SetupStep.Failed("denied"), SetupStep.of(json("""{"status":"failed","reason":"denied"}""")))
        assertEquals(SetupStep.Failed(null), SetupStep.of(null))
    }

    /** Only the marks this app knows leave a kind to the web; an older instance sends none. */
    @Test fun aKindSaysWhereItsConnectFinishes() {
        fun kind(finishesOn: String) = ConnectionKind.of(json("""{"kind":"k","name":"K"$finishesOn}"""))!!.let { it.managedOnTheWeb to it.needsAComputer }
        assertEquals(true to false, kind(""","finishesOn":"web""""))
        assertEquals(true to true, kind(""","finishesOn":"computer""""))
        assertEquals(false to false, kind(""","finishesOn":"desk""""))
        assertEquals(false to false, kind(""))
    }

    @Test fun anAccountSaysWhatRomeReaches() {
        fun account(fields: String) = ConnectionAccount.of(json("""{"id":"a","name":"Rome","handle":"lin","status":{"state":"working"}$fields}"""))!!
        val github = account(
            ""","reach":{"of":"repositories","parts":[{"owner":"ada","chosen":{"names":["site","api"],"more":3}},{"owner":"acme","chosen":"all"},
            {"owner":"rome","chosen":{"names":null,"more":null}}],"change":{"url":"https://github.com/apps/rome-os/installations/new"}}""",
        )
        assertEquals(
            AccountReach(
                AccountReach.Of.Repositories,
                listOf(AccountReach.Part("ada", names = listOf("site", "api"), more = 3), AccountReach.Part("acme", all = true), AccountReach.Part("rome")),
                AccountReach.Change.Page("https://github.com/apps/rome-os/installations/new"),
            ),
            github.reach,
        )
        val notion = account(""","reach":{"of":"pages","parts":[{"owner":null,"chosen":{"names":["Roadmap",""],"more":null}}],"change":{"start":"/api/connections/n-1/start"}}""").reach
        assertEquals(listOf(AccountReach.Part(names = listOf("Roadmap", ""))), notion?.parts)
        assertEquals(AccountReach.Change.SignIn(ConnectAction.Start("/api/connections/n-1/start")), notion?.change)
        assertNull(account(""","reach":{"of":"calendars","parts":[]}""").reach)
        assertNull(account("").reach)
        // Rome's Discord bot is told apart by its servers.
        assertEquals("Hikes, Product", account(""","communities":[{"id":"1","name":"Hikes"},{"id":"2","name":"Product"}]""").label)
        assertEquals("lin", account(""","communities":[]""").label)
    }
}
