import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// A release carries the version of its android-vX.Y.Z tag (-PromeVersion=X.Y.Z,
// see .github/workflows/android-release.yml). The version code follows from it,
// so a newer release always installs over an older one.
val romeVersion = providers.gradleProperty("romeVersion").getOrElse("0.1.0")
val romeVersionCode = romeVersion.split(".").let { parts ->
    val numbers = parts.map { it.toIntOrNull() ?: -1 }
    require(numbers.size == 3 && numbers.all { it in 0..999 }) {
        "romeVersion must be X.Y.Z with each part 0-999, got $romeVersion"
    }
    numbers[0] * 1_000_000 + numbers[1] * 1_000 + numbers[2]
}

// The release key comes from the environment, and only on the release workflow:
// a PKCS12 keystore with the key "rome", whose key password is the store's.
// Without it a release build comes out unsigned.
val releaseKeystore = providers.environmentVariable("ROME_ANDROID_KEYSTORE").orNull

android {
    namespace = "cc.romeos.mobile"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "cc.romeos.mobile"
        minSdk = 28
        targetSdk = 37
        versionCode = romeVersionCode
        versionName = romeVersion
        buildConfigField("String", "CLOUD_ORIGIN", "\"https://romeos.cc\"")
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                val password = providers.environmentVariable("ROME_ANDROID_KEYSTORE_PASSWORD").get()
                storeFile = file(releaseKeystore)
                storePassword = password
                keyAlias = "rome"
                keyPassword = password
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
            resValue("string", "app_name", "Rome Dev")
        }
        release {
            resValue("string", "app_name", "Rome")
            // R8 drops the code and resources the app never reaches. The
            // libraries bring their own keep rules; proguard-rules.pro holds the app's.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // The languages of res/values-* listed for the system's per-app language page (Android 13+),
    // which Settings' Language opens.
    androidResources {
        generateLocaleConfig = true
    }

    buildFeatures {
        compose = true
        aidl = true
        buildConfig = true
        resValues = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
        unitTests.isIncludeAndroidResources = true
    }
}

/**
 * Writes the colors both native apps share (design/colors.json) as Android
 * color resources, light in values/ and dark in values-night/. Each theme of
 * design/themes.json becomes an array of its id, its name, then a pair for
 * each color it changes: the color resource and its value in the theme.
 * `R.array.color_themes` lists the arrays in the file's order.
 */
abstract class SharedColorsTask : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val source: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val themes: RegularFileProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun write() {
        val colors = JsonSlurper().parse(source.get().asFile) as Map<*, *>
        val themes = (JsonSlurper().parse(themes.get().asFile) as List<*>).map { it as Map<*, *> }
        for ((mode, folder) in listOf("light" to "values", "dark" to "values-night")) {
            val lines = colors.map { (name, pair) ->
                "    <color name=\"$name\">${argb("$name.$mode", (pair as Map<*, *>)[mode])}</color>"
            }
            output.file("$folder/colors.xml").get().asFile.apply { parentFile.mkdirs() }
                .writeText(lines.joinToString("\n", "<resources>\n", "\n</resources>\n"))
            val arrays = themes.map { theme ->
                val changed = (theme["colors"] as Map<*, *>).flatMap { (name, pair) ->
                    listOf("@color/$name", argb("${theme["id"]}.$name.$mode", (pair as Map<*, *>)[mode]))
                }
                array("color_theme_${theme["id"]}", listOf(theme["id"], theme["name"]) + changed)
            }
            output.file("$folder/color_themes.xml").get().asFile
                .writeText((arrays + array("color_themes", themes.map { "@array/color_theme_${it["id"]}" })).joinToString("\n", "<resources>\n", "\n</resources>\n"))
        }
    }

    private fun array(name: String, items: List<Any?>) =
        items.joinToString("\n", "    <array name=\"$name\">\n", "\n    </array>") { "        <item>$it</item>" }

    /** `"#F4F3EF"`, or `{ "hex": "#FFFFFF", "alpha": 0.78 }`, as Android's #AARRGGBB. */
    private fun argb(at: String, shade: Any?): String {
        val fields = shade as? Map<*, *> ?: mapOf("hex" to shade, "alpha" to 1)
        val hex = fields["hex"] as? String
        val alpha = (fields["alpha"] as? Number)?.toDouble()
        require(hex != null && Regex("#[0-9A-Fa-f]{6}").matches(hex) && alpha != null && alpha in 0.0..1.0) {
            "design/: $at must be \"#RRGGBB\" or { hex, alpha }, got $shade"
        }
        return "#%02X%s".format((alpha * 255 + 0.5).toInt(), hex.drop(1))
    }
}

val sharedColors = tasks.register<SharedColorsTask>("sharedColors") {
    source = rootProject.layout.projectDirectory.file("../design/colors.json")
    themes = rootProject.layout.projectDirectory.file("../design/themes.json")
}

androidComponents {
    onVariants { it.sources.res?.addGeneratedSourceDirectory(sharedColors, SharedColorsTask::output) }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.core.splashscreen)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.lifecycle.viewmodel.navigation3)
    implementation(libs.androidx.navigation3.runtime)
    implementation(libs.androidx.navigation3.ui)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.window)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.datasource.okhttp)
    implementation(libs.androidx.media3.ui)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.material3.adaptive)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.okhttp)
    implementation(libs.coil.compose)
    implementation(libs.coil.network.okhttp)
    implementation(libs.coil.svg)
    implementation(libs.markdown.m3)
    implementation(libs.markdown.coil3)

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.compose.ui.test.junit4)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}
