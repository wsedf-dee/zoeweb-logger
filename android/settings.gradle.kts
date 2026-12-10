pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // usb-serial-for-android is published only on JitPack; restrict JitPack to that one artifact
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter { includeModule("com.github.mik3y", "usb-serial-for-android") }
        }
    }
}
rootProject.name = "zoeweb-logger-android"
include(":app")
