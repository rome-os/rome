package cc.romeos.mobile.ui

/**
 * Columns that share `room`: each as wide as it asks (`ideal`) when they all fit, else none
 * narrower than its longest word (`least`), and the wide ones giving up the rest alike.
 */
internal fun tableWidths(ideal: IntArray, least: IntArray, room: Int): IntArray {
    if (ideal.sum() <= room) return ideal
    val needed = least.sum()
    if (needed >= room) return IntArray(ideal.size) { (least[it].toLong() * room / needed.coerceAtLeast(1)).toInt() }
    // The widest share at which every column fits, each between its least and its own width.
    fun widths(share: Int) = IntArray(ideal.size) { share.coerceIn(least[it], maxOf(least[it], ideal[it])) }
    var low = 0
    var high = room
    while (high - low > 1) {
        val middle = (low + high) / 2
        if (widths(middle).sum() > room) high = middle else low = middle
    }
    return widths(low)
}
