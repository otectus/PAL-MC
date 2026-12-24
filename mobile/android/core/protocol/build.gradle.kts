plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
}

dependencies {
    api(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.core)
    testImplementation(libs.junit)
}

java {
    toolchain.languageVersion.set(JavaLanguageVersion.of(17))
}

val repositoryRoot = rootProject.projectDir.resolve("../..").canonicalFile
tasks.withType<Test>().configureEach {
    systemProperty("pal.repositoryRoot", repositoryRoot.path)
    inputs.dir(repositoryRoot.resolve("protocol/mobile/v1")).withPropertyName("protocolFixtures")
    inputs.file(repositoryRoot.resolve("tests/fixtures/memory-citations.json")).withPropertyName("citationFixtures")
    inputs.file(repositoryRoot.resolve("tests/fixtures/activity-labels.json")).withPropertyName("activityFixtures")
}
