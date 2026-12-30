package cc.romeos.mobile

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import cc.romeos.mobile.auth.CloudAuth
import cc.romeos.mobile.auth.LoginProvider
import cc.romeos.mobile.settings.Appearance
import cc.romeos.mobile.ui.RomeApp
import cc.romeos.mobile.ui.RomeTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val model: AppModel by viewModels()

    /** Settings' Appearance over the system's light or dark, for every screen of the app; a new one recreates the activity. */
    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        Appearance.read(newBase).over(newBase.resources.configuration)?.let(::applyOverrideConfiguration)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val launch = installSplashScreen()
        val splashUntil = SystemClock.elapsedRealtime() + 1_500
        super.onCreate(savedInstanceState)
        var opening = savedInstanceState == null
        launch.setKeepOnScreenCondition {
            opening = opening && SystemClock.elapsedRealtime() < splashUntil &&
                model.preview.value == null && model.phase.value.let { it == Phase.Starting || it is Phase.Connecting }
            opening
        }
        enableEdgeToEdge()
        // Back from the first page leaves the app running, as Android 12 and later do by themselves for an app
        // opened from its icon. First here, so every page's own Back comes before it.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
            onBackPressedDispatcher.addCallback(this) { moveTaskToBack(true) }
        }
        if (savedInstanceState == null) handle(intent)
        // Android's page for an update (its install setting, its confirm) opens once the app is in front,
        // if it was left while downloading.
        model.update?.let { update ->
            lifecycleScope.launch {
                repeatOnLifecycle(Lifecycle.State.STARTED) {
                    update.systemPage.collect { page ->
                        if (page != null) {
                            update.systemPageOpened()
                            startActivity(page)
                        }
                    }
                }
            }
        }
        setContent {
            RomeTheme {
                RomeApp(model, onSignIn = ::signIn)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onStart() {
        super.onStart()
        model.foreground(true)
    }

    override fun onResume() {
        super.onResume()
        // Back in front without the sign-in callback (it arrives in onNewIntent, before this):
        // a sign-in page left open is left. The model holds the sign-in, so it holds across a restart.
        model.signInLeft()
        model.stays()
    }

    override fun onStop() {
        model.foreground(false)
        super.onStop()
    }

    private fun signIn(provider: LoginProvider) {
        val page = model.beginSignIn(provider) ?: return
        CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, page)
    }

    private fun handle(intent: Intent?) {
        val data = intent?.data
        if (intent?.action == Intent.ACTION_VIEW && data?.scheme == CloudAuth.CALLBACK_SCHEME) {
            model.completeSignIn(data)
            return
        }
        if (intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE) {
            // Opened again from Recents, the task still has the share that started it.
            if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) model.receiveShare(intent)
            return
        }
        // Debug builds: `adb shell am start ... --es localOrigin <url> --es localUser <id> --es localPassword <pw>`
        // opens a local Rome with its test guardian, agreed to the AI data consent unless `--es aiConsent ask`.
        if (BuildConfig.DEBUG) {
            val origin = intent?.getStringExtra("localOrigin")
            val user = intent?.getStringExtra("localUser")
            val password = intent?.getStringExtra("localPassword")
            if (origin != null && user != null && password != null) model.openLocal(AppModel.LocalLogin(origin.trimEnd('/'), user, password, askConsent = intent.getStringExtra("aiConsent") == "ask"))
        }
    }
}
