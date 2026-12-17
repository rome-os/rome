package cc.romeos.mobile

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import cc.romeos.mobile.auth.CloudAuth
import cc.romeos.mobile.auth.LoginProvider
import cc.romeos.mobile.settings.Appearance
import cc.romeos.mobile.ui.RomeApp
import cc.romeos.mobile.ui.RomeTheme

class MainActivity : ComponentActivity() {
    private val model: AppModel by viewModels()

    /** Settings' Appearance over the system's light or dark, for every screen of the app; a new one recreates the activity. */
    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        Appearance.read(newBase).over(newBase.resources.configuration)?.let(::applyOverrideConfiguration)
    }

    /** A sign-in page is open in a Custom Tab; coming back without its callback leaves it. */
    private var signInOpen = false

    override fun onCreate(savedInstanceState: Bundle?) {
        // Android's launch screen stays while the app first opens the Rome it used, so the
        // phone shows one launch screen, not that and then the app's own "Opening" page.
        val launch = installSplashScreen()
        super.onCreate(savedInstanceState)
        var opening = true
        launch.setKeepOnScreenCondition {
            opening = opening && model.phase.value.let { it == Phase.Starting || it == Phase.Connecting }
            opening
        }
        enableEdgeToEdge()
        if (savedInstanceState == null) handle(intent)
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
        if (signInOpen) {
            signInOpen = false
            model.signInLeft()
        }
    }

    override fun onStop() {
        model.foreground(false)
        super.onStop()
    }

    private fun signIn(provider: LoginProvider) {
        val page = model.beginSignIn(provider)
        signInOpen = true
        CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, page)
    }

    private fun handle(intent: Intent?) {
        val data = intent?.data
        if (intent?.action == Intent.ACTION_VIEW && data?.scheme == CloudAuth.CALLBACK_SCHEME) {
            signInOpen = false
            model.completeSignIn(data)
            return
        }
        // Debug builds: `adb shell am start ... --es localOrigin <url> --es localUser <id> --es localPassword <pw>`
        // opens a local Rome with its test guardian.
        if (BuildConfig.DEBUG) {
            val origin = intent?.getStringExtra("localOrigin")
            val user = intent?.getStringExtra("localUser")
            val password = intent?.getStringExtra("localPassword")
            if (origin != null && user != null && password != null) model.openLocal(AppModel.LocalLogin(origin.trimEnd('/'), user, password))
        }
    }
}
