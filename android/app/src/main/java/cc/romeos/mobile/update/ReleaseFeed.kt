package cc.romeos.mobile.update

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.io.OutputStream
import java.security.MessageDigest

/** A newer release of the app, ready to download: `Rome-<version>.apk` on the `android-v<version>` release. */
data class Offer(val version: String, val apk: String, val sha256: String) {
    val tag: String get() = "android-v$version"
}

/**
 * The app's releases on GitHub, as `.github/workflows/android-release.yml` publishes them: an
 * `android-vX.Y.Z` tag whose release holds `Rome-X.Y.Z.apk` and its `SHA256SUMS`. The runtime's
 * releases hold GitHub's Latest badge, so the newest one is found from the tags.
 */
class ReleaseFeed(
    private val client: OkHttpClient,
    private val api: HttpUrl = "https://api.github.com/".toHttpUrl(),
    private val site: HttpUrl = "https://github.com/".toHttpUrl(),
) {
    /**
     * The newest published release above [current], a version code, or null when there is none.
     * A tag whose release is not out (its build is running, or failed) is passed over. Throws
     * [IOException] when GitHub cannot be read.
     */
    suspend fun newest(current: Int): Offer? = withContext(Dispatchers.IO) {
        val refs = get(api.newBuilder().addPathSegments("repos/$REPO/git/matching-refs/tags/android-v").build())
            ?: return@withContext null
        val newer = versions(refs).filter { versionCode(it)!! > current }.sortedByDescending { versionCode(it) }
        for (version in newer) {
            val sums = get(asset("android-v$version", SUMS)) ?: continue
            val apk = "Rome-$version.apk"
            val hash = hashOf(sums, apk) ?: continue
            return@withContext Offer(version, apk, hash)
        }
        null
    }

    /** The release's page, which says what changed. */
    fun page(offer: Offer): String = site.newBuilder().addPathSegments("$REPO/releases/tag").addPathSegment(offer.tag).build().toString()

    /**
     * Writes the offer's APK to [out] as it comes, and answers whether it is the file its
     * `SHA256SUMS` names. [progress] hears the bytes so far and the whole size (-1 unknown).
     */
    suspend fun download(offer: Offer, out: OutputStream, progress: (Long, Long) -> Unit): Boolean = withContext(Dispatchers.IO) {
        client.newCall(Request.Builder().url(asset(offer.tag, offer.apk)).build()).execute().use { response ->
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            val total = response.body.contentLength()
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(64 * 1024)
            var done = 0L
            response.body.byteStream().use { input ->
                while (true) {
                    ensureActive()
                    val read = input.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                    out.write(buffer, 0, read)
                    done += read
                    progress(done, total)
                }
            }
            digest.digest().joinToString("") { "%02x".format(it) } == offer.sha256
        }
    }

    private fun asset(tag: String, name: String): HttpUrl =
        site.newBuilder().addPathSegments("$REPO/releases/download").addPathSegment(tag).addPathSegment(name).build()

    /** The body of a 2xx, null for a 404; anything else throws. */
    private fun get(url: HttpUrl): String? {
        val request = Request.Builder().url(url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .build()
        client.newCall(request).execute().use { response ->
            if (response.code == 404) return null
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            return response.body.string()
        }
    }

    companion object {
        const val REPO = "rome-os/rome"
        const val SUMS = "SHA256SUMS"

        private val VERSION = Regex("""^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$""")

        /** X.Y.Z's version code, as `app/build.gradle.kts` makes it: X*1000000 + Y*1000 + Z. Null when it is not one. */
        fun versionCode(version: String): Int? {
            val match = VERSION.matchEntire(version) ?: return null
            val (x, y, z) = match.destructured
            return x.toInt() * 1_000_000 + y.toInt() * 1_000 + z.toInt()
        }

        /** The release versions among `matching-refs`' tags; anything else is ignored. */
        fun versions(refs: String): List<String> {
            val list = runCatching { Json.parseToJsonElement(refs) as? JsonArray }.getOrNull() ?: throw IOException("Unexpected tags")
            return list.mapNotNull { item ->
                val ref = ((item as? JsonObject)?.get("ref") as? JsonPrimitive)?.content ?: return@mapNotNull null
                ref.removePrefix("refs/tags/android-v").takeIf { ref.startsWith("refs/tags/android-v") && versionCode(it) != null }
            }
        }

        /** The SHA-256 `sha256sum` wrote for [name] (`<hash>  <name>`, `*` before a binary-mode name), lowercased. */
        fun hashOf(sums: String, name: String): String? = sums.lineSequence().firstNotNullOfOrNull { line ->
            val parts = line.trim().split(Regex("\\s+"), limit = 2)
            val hash = parts.getOrNull(0)?.lowercase()
            if (parts.size == 2 && parts[1].removePrefix("*") == name && hash != null && hash.length == 64 && hash.all { it in "0123456789abcdef" }) hash else null
        }
    }
}
