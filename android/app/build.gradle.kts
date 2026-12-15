import javax.inject.Inject

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.wsedfdee.zoeweblogger"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.wsedfdee.zoeweblogger"
        minSdk = 29
        targetSdk = 36
        versionCode = 15
        versionName = "0.3.4-phase-c"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        // Phase C A/B spike (docs/ANDROID_PHASE_C_DESIGN.md, section 11). THROW-AWAY:
        // its code lives only in src/spike/, it installs next to the normal app under its
        // own application id, and it is removed before the Phase C PR.
        create("spike") {
            initWith(getByName("debug"))
            applicationIdSuffix = ".spike"
            versionNameSuffix = "-spike"
            matchingFallbacks += listOf("debug")
        }
        release {
            // Phase A ships debug builds only; no production signing is configured here.
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = false
    }

    testOptions {
        unitTests.isReturnDefaultValues = false
        unitTests.isIncludeAndroidResources = true
        // shared read-only vectors, also checked by the Node tests (test/readonly-filter-vectors.test.mjs)
        unitTests.all { test ->
            val vectors = rootProject.file("../test/fixtures/readonly-filter-vectors.json")
            test.inputs.file(vectors)
            test.systemProperty("zoeweb.readonlyVectors", vectors.absolutePath)
            // shared scheduling vectors and ELM transcripts (test/scheduler-vectors.test.mjs, test/elm-transcripts.test.mjs)
            val fixtures = rootProject.file("../test/fixtures")
            test.inputs.dir(fixtures)
            test.systemProperty("zoeweb.fixtures", fixtures.absolutePath)
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
    // Used ONLY to identify a candidate driver (probeDevice). Phase A never opens a port.
    implementation("com.github.mik3y:usb-serial-for-android:3.12.0")

    testImplementation("junit:junit:4.13.2")
    // real org.json on the JVM test classpath (android.jar only has stubs)
    testImplementation("org.json:json:20250517")
    // JVM tests of the SQLite recording store run against a real SQLite (Robolectric native mode)
    testImplementation("org.robolectric:robolectric:4.18.1")
    testImplementation("androidx.test:core:1.7.0")
}

/*
 * Bundle the shared ZoeWeb web app (repository root) into the APK as assets.
 * The web source stays where it is; it is copied at build time, never duplicated
 * in git. sw.js is left out on purpose: the WebView loads bundled files, and a
 * service worker cache could only serve stale code after an app update.
 */
abstract class CopyWebAssets : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val webFiles: ConfigurableFileCollection

    @get:Input
    abstract val buildLabel: Property<String>

    @get:Internal
    abstract val webRoot: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun copy() {
        val label = buildLabel.get()
        val marker = """<script type="module" src="js/main.js"></script>"""
        val buildInfo = """<script>window.__ZOEWEB_BUILD__={"version":"$label","date":null,"standalone":false,"platform":"android"};</script>"""
        fs.sync {
            from(webRoot) {
                include(WEB_INCLUDES)
            }
            into(outputDir)
            filesMatching("index.html") {
                filter { line -> if (line.contains(marker)) line.replace(marker, "$buildInfo\n  $marker") else line }
            }
        }
        val index = outputDir.get().file("index.html").asFile
        check(index.readText().contains("window.__ZOEWEB_BUILD__")) {
            "index.html template changed: build marker not injected"
        }
        check(!outputDir.get().file("sw.js").asFile.exists()) { "sw.js must not be bundled" }
    }

    companion object {
        val WEB_INCLUDES = listOf(
            "index.html", "manifest.webmanifest", "LICENSE",
            "css/**", "js/**", "assets/**", "icons/**",
        )
    }
}

val webRootDir = rootProject.layout.projectDirectory.dir("..")
val gitDescribe = providers.exec {
    commandLine("git", "-C", webRootDir.asFile.absolutePath, "describe", "--tags", "--always", "--dirty")
    isIgnoreExitValue = true
}.standardOutput.asText.map { it.trim().ifEmpty { "dev" } }

val copyWebAssets = tasks.register<CopyWebAssets>("copyWebAssets") {
    webRoot.set(webRootDir)
    webFiles.from(webRootDir.asFileTree.matching { include(CopyWebAssets.WEB_INCLUDES) })
    buildLabel.set(gitDescribe.map { "$it-android" })
    outputDir.set(layout.buildDirectory.dir("generated/zoeweb-web"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(copyWebAssets, CopyWebAssets::outputDir)
    }
}
