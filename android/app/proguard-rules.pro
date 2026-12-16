# R8 rules for release builds. The libraries bring their own keep rules
# (kotlinx.serialization, OkHttp, Coil, Compose); this file holds only the app's.

# Shrink and optimize, but keep class and method names: the code is open
# source, so renaming hides nothing, and a crash's stack trace then reads
# without a mapping file kept for each release.
-dontobfuscate
