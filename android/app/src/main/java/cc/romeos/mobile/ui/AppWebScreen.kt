package cc.romeos.mobile.ui

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import cc.romeos.mobile.BuildConfig
import cc.romeos.mobile.R
import cc.romeos.mobile.apps.AppAction
import cc.romeos.mobile.apps.AppLinks
import cc.romeos.mobile.apps.AppPage
import cc.romeos.mobile.apps.AppQuote
import cc.romeos.mobile.apps.InstancePages
import cc.romeos.mobile.apps.RecentApps
import cc.romeos.mobile.chat.Screen
import cc.romeos.mobile.chat.Workspace
import cc.romeos.mobile.net.InstalledApp
import cc.romeos.mobile.net.InstanceApi
import cc.romeos.mobile.net.InstanceSession
import cc.romeos.mobile.net.RomeJson
import cc.romeos.mobile.settings.Appearance
import cc.romeos.mobile.settings.LanguageSync
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * One app, or a page of the dashboard, full screen (AppWebScreen on iOS): the Rome's own page in
 * a web view that holds only this Rome's session and follows the app's look and language. An
 * app's page has a button to its main chat and the app's own menu; text selected in it offers
 * Ask Rome, which puts the selection in that chat's composer. A link to another site opens in the
 * browser. Back goes back in the page while it can, then closes it.
 */
@Composable
internal fun AppWebScreen(workspace: Workspace, web: AppWeb) {
    val page = web.page
    val app = page.app
    val context = LocalContext.current
    val apps by workspace.apps.collectAsStateWithLifecycle()
    val account by workspace.account.collectAsStateWithLifecycle()
    val acting by workspace.appActions.acting.collectAsStateWithLifecycle()
    val opening by workspace.appChatOpening.collectAsStateWithLifecycle()
    val romeName by workspace.name.collectAsStateWithLifecycle()
    // The app as the list last read it, for its menu; the one opened when the list does not hold it.
    val current = app?.let { opened -> apps?.firstOrNull { it.id == opened.id } ?: opened }
    // The app's own menu, as the web's: for an app, never for a visitor.
    val manages = app != null && account?.guardian != false
    var confirming by remember { mutableStateOf<AppAction?>(null) }

    // Apps keeps the apps last opened from this phone at its top. The menu goes by the app as the server now says it is.
    LaunchedEffect(page) {
        if (app == null) return@LaunchedEffect
        RecentApps.of(context, workspace.api.originUrl.host).record(app.id)
        if (manages) workspace.appActions.refresh(apps = true)
    }
    // Ask Rome: the selection, quoted with a link to its page, in the app's main chat composer.
    val askRome by rememberUpdatedState<((String, String?) -> Unit)?>(
        app?.let { opened ->
            { text, url ->
                AppQuote.text(text)?.let { quote ->
                    val markdown = AppQuote.markdown(quote, opened.name, opened.id, AppQuote.page(url, opened.id)) + "\n\n"
                    workspace.openAppChat(opened, page) { it.prefill(markdown) }
                }
            }
        },
    )
    SideEffect {
        web.view.onAskRome = askRome
        // The renderer died: Try again opens the page anew, in a new view.
        web.reopen = {
            val at = web.shownUrl ?: page.url
            workspace.closePage(page)
            if (app != null) workspace.openApp(app, at) else workspace.openPage(at)
        }
    }
    // A file input in the page: the system's picker.
    val chooser = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        web.chooserDone(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
    }
    web.openChooser = { intent ->
        try {
            chooser.launch(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }
    BackHandler(enabled = web.canGoBack) { web.view.goBack() }
    val run: (AppAction) -> Unit = { action ->
        val target = current ?: app
        when {
            target == null -> Unit
            action.opensDetails -> workspace.openPage(AppLinks.detailsUrl(workspace.api.session.origin, target.id))
            action.confirms -> confirming = action
            else -> {
                val write = workspace.appActions.perform(action, target)
                // A new release, or the app turned on or off: the page shows it, under the app's chat too.
                web.view.scope.launch { if (write.await() && action.changesApp) web.reload() }
            }
        }
    }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).statusBarsPadding()) {
        WebHeader(
            workspace = workspace,
            title = app?.name ?: romeName,
            app = current,
            chatOpening = app != null && opening == app.id,
            onClose = { workspace.closePage(page) },
            onChat = app?.let { opened -> { workspace.openAppChat(opened, page) } },
            acting = app != null && acting?.appId == app.id,
            menu = { buildList {
                if (manages && current != null) addAll(appMenu(current, workspace.appActions, run))
                add(
                    listOf(
                        MenuAction(stringResource(R.string.reload), RomeIcons.Refresh) { web.reload() },
                        MenuAction(stringResource(R.string.open_in_browser), RomeIcons.OpenOutside) {
                            openOutside(context, web.shownUrl ?: page.url)
                        },
                    ),
                )
            } },
        )
        Box(Modifier.fillMaxSize()) {
            AndroidView(
                factory = { web.view.also { (it.parent as? ViewGroup)?.removeView(it) } },
                // A web view paints past its own bounds while it loads; unclipped, its first frame covers the header.
                modifier = Modifier.fillMaxSize().navigationBarsPadding().imePadding().clipToBounds(),
                onReset = null,
            )
            if (web.failed) {
                Column(
                    Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(horizontal = 32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Text(stringResource(R.string.could_not_open_app), fontSize = 17.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
                    Spacer(Modifier.height(6.dp))
                    Text(stringResource(R.string.check_network_hint), fontSize = 15.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
                    Spacer(Modifier.height(16.dp))
                    OutlinedButton(onClick = web::reload) { Text(stringResource(R.string.try_again)) }
                }
            } else if (web.loading) {
                // A thin bar while it loads, held short of the end until the app itself shows.
                Box(
                    Modifier
                        .fillMaxWidth(web.progress.coerceIn(0.05f, 0.9f))
                        .height(2.dp)
                        .background(MaterialTheme.colorScheme.primary),
                )
            }
            // A write's failure says so here: the chat's notices are under this page.
            AppActionNotices(workspace.appActions, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().widthIn(max = Layout.ReadableWidth))
        }
    }
    confirming?.let { action ->
        val target = current ?: return@let
        UninstallDialog(target, erase = action == AppAction.UninstallAndErase, onDismiss = { confirming = null }) {
            confirming = null
            val write = workspace.appActions.perform(action, target)
            // The app is gone: nothing is left to show.
            web.view.scope.launch { if (write.await()) workspace.closePage(page) }
        }
    }
}

/** Close, the page's name, the app's chat button and the menu, as iOS's sheet header. */
@Composable
private fun WebHeader(
    workspace: Workspace,
    title: String,
    app: InstalledApp?,
    chatOpening: Boolean,
    onClose: () -> Unit,
    onChat: (() -> Unit)?,
    acting: Boolean,
    menu: @Composable () -> List<List<MenuAction>>,
) {
    var open by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 6.dp),
    ) {
        GlassCircleButton(onClick = onClose, label = stringResource(R.string.close)) {
            Icon(RomeIcons.Close, contentDescription = null)
        }
        Row(
            Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
        ) {
            if (app != null) AppIcon(workspace, app.id, app.name, 22.dp)
            Text(
                title,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.semantics { heading() },
            )
        }
        if (onChat != null && app != null) {
            GlassCircleButton(onClick = onChat, label = stringResource(R.string.chat_with_app, app.name)) {
                if (chatOpening) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                } else {
                    Icon(RomeIcons.ChatBubble, contentDescription = null, modifier = Modifier.size(20.dp))
                }
            }
        }
        Box {
            GlassCircleButton(onClick = { open = true }, label = stringResource(R.string.more_options)) {
                if (acting) {
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                } else {
                    Icon(RomeIcons.MoreVert, contentDescription = null)
                }
            }
            RomeMenu(expanded = open, onDismiss = { open = false }, groups = menu())
        }
    }
}

private fun openOutside(context: Context, url: String) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        // Nothing on the phone opens web pages.
    }
}

/**
 * A page's web view and what the screen shows of it, kept while the page is on the back stack,
 * so an app under its chat comes back as it was.
 */
@Stable
internal class AppWeb(val page: AppPage, val view: AppWebView) {
    var progress by mutableFloatStateOf(0f)
    /** An app's page shows the app itself, not only the page that mounts it (`AppShown`). A page of the dashboard shows once loaded. */
    var appShown by mutableStateOf(true)
    var failed by mutableStateOf(false)
    var canGoBack by mutableStateOf(false)
    /** The page shown now, followed as the app moves within it. */
    var shownUrl by mutableStateOf<String?>(null)
    /** The renderer died: the view is gone, and Try again makes a new one. */
    var gone by mutableStateOf(false)
    var waitsForApp = false

    /** Opens the system's picker for a file input; false when nothing can. */
    var openChooser: (Intent) -> Boolean = { false }
    private var chooserCallback: ValueCallback<Array<Uri>>? = null
    /** Opens the page anew, after its renderer died. */
    var reopen: () -> Unit = {}

    val loading: Boolean get() = progress < 1f || (waitsForApp && !appShown)

    fun choose(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        chooserCallback?.onReceiveValue(null)
        chooserCallback = callback
        if (openChooser(params.createIntent())) return true
        chooserCallback = null
        return false
    }

    fun chooserDone(uris: Array<Uri>?) {
        chooserCallback?.onReceiveValue(uris)
        chooserCallback = null
    }

    fun reload() {
        if (gone) return reopen()
        failed = false
        view.start(again = view.url != null)
    }
}

/**
 * The web views of the pages open full screen, by page. A page's view lives while the page is
 * open, under its app's chat too, or still on screen as it leaves; [sweep] ends the others.
 */
@Stable
internal class AppWebs(private val context: Context, private val workspace: Workspace) {
    private val webs = mutableMapOf<AppPage, AppWeb>()
    private val shown = mutableSetOf<AppPage>()

    fun of(page: AppPage): AppWeb = webs.getOrPut(page) { AppWeb(page, AppWebView(context)).also { it.view.setUp(it, workspace) } }

    /** The page's screen came on screen, or left it. */
    fun shown(page: AppPage, on: Boolean) {
        if (on) shown += page else shown -= page
        sweep()
    }

    /** Ends the views of the pages that are neither open nor on screen. */
    fun sweep() {
        val open = workspace.pages.value.mapNotNull { (it as? Screen.Web)?.page }
        webs.keys.filter { page -> open.none { it === page } && page !in shown }.forEach { webs.remove(it)?.view?.destroyQuietly() }
    }

    fun releaseAll() {
        webs.values.forEach { it.view.destroyQuietly() }
        webs.clear()
        shown.clear()
    }
}

/**
 * The web view. Its pages hold the Rome's session cookie and nothing of another Rome's; the
 * dashboard's look and language are set before the page's own scripts run. A selection's menu
 * has Ask Rome first, when the page takes it; everything else in the menu is WebView's own.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
internal class AppWebView(context: Context) : WebView(context) {
    /** What Ask Rome does with the selected text and the page it is on; null where the page takes none. */
    var onAskRome: ((String, String?) -> Unit)? = null
    private lateinit var web: AppWeb
    private lateinit var session: InstanceSession
    private lateinit var origin: String
    private lateinit var language: String
    private var secure = false
    private var hidden = false
    /** The view's own work (its loads, what follows an app write from its menu); it ends with the view. */
    val scope = MainScope()
    private var load: Job? = null
    private val main = Handler(Looper.getMainLooper())
    private val endWait = Runnable { web.appShown = true }

    /** `hidden`: the page is never shown (`SettingsPreload`), and takes itself as out of view. */
    fun setUp(web: AppWeb, workspace: Workspace, hidden: Boolean = false) {
        this.web = web
        this.hidden = hidden
        val api = workspace.api
        session = api.session
        origin = InstanceApi.originOf(api.originUrl)
        secure = api.originUrl.isHttps
        language = LanguageSync.code(Locale.getDefault().language)
        // WebView gives a page no viewport height while its own height wraps, and Settings' dialog is sized by that.
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.userAgentString = InstancePages.userAgent(settings.userAgentString, BuildConfig.VERSION_NAME)
        val theme = when (Appearance.read(context)) {
            Appearance.Automatic -> "system"
            Appearance.Light -> "light"
            Appearance.Dark -> "dark"
        }
        val rules = setOf(origin)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(this, AppScripts.settings(theme, language), rules)
            if (hidden) WebViewCompat.addDocumentStartJavaScript(this, AppScripts.HIDDEN, rules)
            // Only an app's page waits for its app, and only when the page can say it shows.
            if (web.page.app != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                web.waitsForApp = true
                WebViewCompat.addWebMessageListener(this, AppScripts.SHOWN, rules) { _, _, _, isMainFrame, _ ->
                    if (isMainFrame) shown()
                }
                WebViewCompat.addDocumentStartJavaScript(this, AppScripts.shown(), rules)
            }
        }
        webViewClient = Client()
        webChromeClient = Chrome()
        start()
    }

    /**
     * Loads the page with the session, after every other cookie is gone: the view holds this
     * Rome's alone. A preview's session waits for the open, and its token then; `again` reloads
     * the page shown, with the session's token as it is now.
     */
    fun start(again: Boolean = false) {
        load?.cancel()
        load = scope.launch {
            try {
                session.ready()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The Rome was not opened after all.
                web.failed = true
                web.progress = 1f
                return@launch
            }
            val manager = CookieManager.getInstance()
            manager.setAcceptCookie(true)
            manager.setAcceptThirdPartyCookies(this@AppWebView, false)
            val cookie = "${session.cookieName}=${session.token}; Path=/; HttpOnly; SameSite=Lax" + if (secure) "; Secure" else ""
            val open = {
                manager.setCookie(origin, cookie) {
                    if (!scope.isActive) return@setCookie
                    if (again) reload() else loadUrl(web.page.url, mapOf("Accept-Language" to if (language == "zh-CN") "zh-CN,zh;q=0.9" else "en"))
                }
            }
            // Every web view shares the cookies: a hidden page must not take the session from the one on screen.
            if (hidden) open() else manager.removeAllCookies { open() }
        }
    }

    private fun shown() {
        main.removeCallbacks(endWait)
        web.appShown = true
    }

    fun destroyQuietly() {
        scope.cancel()
        main.removeCallbacks(endWait)
        onAskRome = null
        (parent as? ViewGroup)?.removeView(this)
        stopLoading()
        destroy()
    }

    override fun startActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? =
        super.startActionMode(callback?.takeIf { onAskRome != null }?.let(::AskRomeCallback) ?: callback, type)

    override fun startActionMode(callback: ActionMode.Callback?): ActionMode? =
        super.startActionMode(callback?.takeIf { onAskRome != null }?.let(::AskRomeCallback) ?: callback)

    /** WebView's own selection menu, with Ask Rome added first. */
    private inner class AskRomeCallback(private val base: ActionMode.Callback) : ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
            val made = base.onCreateActionMode(mode, menu)
            // First, and never in the overflow: as a bubble's menu has it.
            if (made) menu.add(Menu.NONE, ASK_ROME, 0, context.getString(R.string.ask_rome)).setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
            return made
        }

        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean = base.onPrepareActionMode(mode, menu)

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
            if (item.itemId != ASK_ROME) return base.onActionItemClicked(mode, item)
            val page = url
            evaluateJavascript(AppScripts.READ_SELECTION) { result ->
                val text = runCatching { (RomeJson.parseToJsonElement(result) as? JsonPrimitive)?.contentOrNull }.getOrNull().orEmpty()
                if (text.isNotBlank()) onAskRome?.invoke(text, page)
            }
            mode.finish()
            return true
        }

        override fun onDestroyActionMode(mode: ActionMode) = base.onDestroyActionMode(mode)

        override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
            if (base is ActionMode.Callback2) base.onGetContentRect(mode, view, outRect) else super.onGetContentRect(mode, view, outRect)
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // Another site, in a frame of the page, stays: only the instance's origin has the cookie.
            if (!request.isForMainFrame) return false
            val url = request.url.toString()
            if (AppLinks.staysInApp(url, origin)) return false
            // A hidden page that landed on the sign-in heads for Rome Cloud by itself: nobody asked for a browser.
            if (hidden) web.failed = true else openOutside(context, url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            // The main frame loads anew (back from an error, a link): the error it showed goes, unless its renderer died.
            if (!web.gone) web.failed = false
            // A new page has not shown its app yet.
            if (web.waitsForApp) {
                main.removeCallbacks(endWait)
                web.appShown = false
            }
        }

        override fun onPageFinished(view: WebView, url: String?) {
            web.progress = 1f
            // A page that never says it shows its app, such as an older Rome's or a sign-in page, shows after a while.
            if (web.waitsForApp && !web.appShown) {
                main.removeCallbacks(endWait)
                main.postDelayed(endWait, AppScripts.LONGEST_WAIT)
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            web.failed = true
            web.progress = 1f
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            web.canGoBack = view.canGoBack()
            if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) web.shownUrl = url
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // The page's renderer died: this view is done, the app is not.
            web.gone = true
            web.failed = true
            web.progress = 1f
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onProgressChanged(view: WebView, newProgress: Int) {
            web.progress = newProgress / 100f
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
            web.choose(callback, params)
    }

    companion object {
        private const val ASK_ROME = 0x524f4d45

        /** Sign-out, or another account: what the pages kept (cookies, storage) goes. */
        fun forgetAll() {
            runCatching {
                CookieManager.getInstance().removeAllCookies(null)
                WebStorage.getInstance().deleteAllData()
            }
        }
    }
}

/** The scripts the web view adds to the Rome's pages (as iOS's `AppWebView`, `AppShownScript`, `AppSelectionScript`). */
internal object AppScripts {
    /** The message the page sends once its app shows. */
    const val SHOWN = "romeAppShown"

    /** How long the bar waits for the app after the page loaded, for a page that never says. */
    const val LONGEST_WAIT = 10_000L

    /**
     * For a page nobody sees: the dashboard marks nothing read and nobody as there in a page out
     * of view, and counts no visit without its runtime config, which holds the analytics ID alone.
     */
    const val HIDDEN = """
        Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
        Object.defineProperty(window, "__ROME_RUNTIME_CONFIG__", { get: () => undefined, set: () => {} });
    """

    /**
     * How many files a drawn Settings page has loaded so far. Null until its section and fonts
     * show, since a file still on its way is not counted, and for another page, such as the sign-in.
     */
    const val SETTINGS_FILES = """
        document.querySelector('[role="dialog"] [data-slot="page"]') && document.fonts.status === "loaded"
          ? performance.getEntriesByType("resource").filter((entry) => !entry.name.includes("/api/")).length
          : null
    """

    /** Set before the page runs, so it opens in the app's look and language. */
    fun settings(theme: String, language: String) = """
        try {
          localStorage.setItem("rome-theme", "$theme");
          localStorage.setItem("rome.lang", "$language");
        } catch (e) {}
    """.trimIndent()

    /**
     * Says once the app has mounted (its shadow root holds its first element), or once the page
     * shows something else in its place, such as an error or an access panel: the page's `main`
     * without an app in it. A slow poll catches a shadow root attached without a change to the page.
     */
    fun shown() = """
        (() => {
          if (window.top !== window) return;
          let done = false;
          const watched = new WeakSet();
          const stop = () => { done = true; observer.disconnect(); clearInterval(timer); clearTimeout(limit); };
          const check = () => {
            if (done) return;
            const app = document.querySelector("[data-app-id]");
            if (app) {
              const root = app.shadowRoot;
              if (root && !watched.has(root)) { watched.add(root); observer.observe(root, { childList: true, subtree: true }); }
              const mount = root && root.getElementById("root");
              if (!mount || !mount.firstElementChild) return;
            } else if (!document.querySelector("main")) {
              return;
            }
            stop();
            try { $SHOWN.postMessage("1"); } catch (e) {}
          };
          const observer = new MutationObserver(check);
          const timer = setInterval(check, 100);
          const limit = setTimeout(stop, ${LONGEST_WAIT * 2});
          observer.observe(document, { childList: true, subtree: true });
          check();
        })();
    """.trimIndent()

    /**
     * The text selected now, cut to a few thousand characters: in a field of the app, else the
     * page's selection; an app's own text sits in its shadow root, which `getComposedRanges` reads.
     */
    val READ_SELECTION = """
        (() => {
          try {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
            if (active && (active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && /^(text|search|url|tel|email)$/i.test(active.type)))
                && typeof active.selectionStart === "number" && active.selectionEnd > active.selectionStart) {
              return active.value.slice(active.selectionStart, active.selectionEnd).slice(0, 4000);
            }
            const selection = document.getSelection();
            if (!selection || selection.rangeCount === 0) return "";
            let text = selection.toString();
            if (!text.trim() && typeof selection.getComposedRanges === "function") {
              const roots = Array.from(document.querySelectorAll("[data-app-id]")).map((host) => host.shadowRoot).filter(Boolean);
              let ranges;
              try { ranges = selection.getComposedRanges({ shadowRoots: roots }); } catch (e) { ranges = selection.getComposedRanges(...roots); }
              const composed = ranges && ranges[0];
              if (composed && !composed.collapsed) {
                const range = document.createRange();
                range.setStart(composed.startContainer, composed.startOffset);
                range.setEnd(composed.endContainer, composed.endOffset);
                text = range.toString();
              }
            }
            return text.slice(0, 4000);
          } catch (e) {
            return "";
          }
        })()
    """.trimIndent()
}
