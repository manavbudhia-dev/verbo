package app.verbo.keyboard

import org.junit.Assert.assertEquals
import org.junit.Test

class EmailSuggestTest {
    @Test fun domainsAfterTheLocalPart() =
        assertEquals(listOf("manav@gmail.com", "manav@outlook.com", "manav@yahoo.com"), EmailSuggest.suggest("manav", emptyList()))

    @Test fun domainsNarrowAfterTheAt() =
        assertEquals(listOf("manav@yahoo.com", "manav@yahoo.co.in"), EmailSuggest.suggest("manav@ya", emptyList()))

    @Test fun savedAddressesComeFirst() =
        assertEquals("manav@zealcoder.in", EmailSuggest.suggest("man", listOf("manav@zealcoder.in"))[0])

    @Test fun emptyFieldOffersSavedAddresses() =
        assertEquals(listOf("a@b.com"), EmailSuggest.suggest("", listOf("a@b.com")))

    @Test fun completeAddressNeedsNothing() =
        assertEquals(emptyList<String>(), EmailSuggest.suggest("manav@gmail.com", emptyList()))

    @Test fun tokenStopsAtCommaOrSpace() = assertEquals("ra", EmailSuggest.token("a@b.com, ra"))

    @Test fun findsAddresses() = assertEquals(listOf("a@b.com", "x.y@z.co.in"), EmailSuggest.found("to a@b.com and x.y@z.co.in"))
}
