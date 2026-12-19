package cc.romeos.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.WindowMetricsCalculator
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
        // Android's launch screen stays while the app first opens the Rome it used, so the
        // phone shows one launch screen, not that and then the app's own "Opening" page.
        val launch = installSplashScreen()
        super.onCreate(savedInstanceState)
        holdPortraitOnPhones()
        var opening = true
        launch.setKeepOnScreenCondition {
            // ...or until what the phone kept of that Rome shows, while it opens.
            opening = opening && model.preview.value == null && model.phase.value.let { it == Phase.Starting || it == Phase.Connecting }
            opening
        }
        enableEdgeToEdge()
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

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // Folded or unfolded: the screen the app is on now decides.
        holdPortraitOnPhones()
    }

    /**
     * A phone stays in portrait, as the iPhone app does; a large screen (a tablet, an unfolded
     * foldable's inner screen) turns freely. Decided by the screen, not the window: its shorter
     * side under 600 dp is a phone, a foldable's outer screen included. Android 16 ignores the
     * request on large screens anyway; asking only on small ones keeps older Android from
     * letterboxing the app on an unfolded screen.
     */
    private fun holdPortraitOnPhones() {
        val screen = WindowMetricsCalculator.getOrCreate().computeMaximumWindowMetrics(this).bounds
        val shorter = minOf(screen.width(), screen.height()) / resources.displayMetrics.density
        val wanted = if (shorter < 600f) ActivityInfo.SCREEN_ORIENTATION_PORTRAIT else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        if (requestedOrientation != wanted) requestedOrientation = wanted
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
