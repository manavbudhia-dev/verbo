package app.verbo.keyboard

/** Completions for email address fields: addresses typed before, then common domains after the "@". */
object EmailSuggest {
    val DOMAINS = listOf("gmail.com", "outlook.com", "yahoo.com", "hotmail.com", "icloud.com", "yahoo.co.in", "rediffmail.com")
    private val ADDRESS = Regex("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}")

    /** The address being typed: the text before the cursor back to the last space, comma or semicolon. */
    fun token(before: String): String = before.takeLastWhile { !it.isWhitespace() && it != ',' && it != ';' }

    fun suggest(token: String, known: List<String>): List<String> {
        if (token.isEmpty()) return known.take(3)
        val saved = known.filter { it.startsWith(token, ignoreCase = true) && !it.equals(token, ignoreCase = true) }
        val at = token.indexOf('@')
        val domains = when {
            at < 0 -> DOMAINS.map { "$token@$it" }
            at == 0 || token.indexOf('@', at + 1) >= 0 -> emptyList()
            else -> {
                val local = token.substring(0, at)
                val typed = token.substring(at + 1).lowercase()
                DOMAINS.filter { it.startsWith(typed) && it != typed }.map { "$local@$it" }
            }
        }
        return (saved + domains).distinctBy { it.lowercase() }.take(3)
    }

    /** Every complete address in [text]. */
    fun found(text: String): List<String> = ADDRESS.findAll(text).map { it.value }.toList()
}
