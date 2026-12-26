/**
 * The short everyday words of each language: enough to tell from the text alone which language a subtitle is in
 * (search/clean.ts) and which old encoding it was saved in (formats/encoding.ts).
 */

/** Text as the lists below are written: lower case, accents in one piece, and the cedilla letters of old Romanian files as today's comma ones. */
export function comparable(text: string): string {
  const t = text.normalize("NFC").toLowerCase();
  return t.includes("ţ") ? t.replace(/ş/g, "ș").replace(/ţ/g, "ț") : t;
}

/** Languages written in Latin letters. */
export const LATIN_WORDS: Record<string, string> = {
  en: "the and you that for with this have not are was but what they his her she him will just from your all can there out about would know get like don't it's i'm",
  de: "und der die das ist nicht ich sie ein eine es mit auf den dem zu für was wir aber auch noch wie ja nein hier mich dich",
  fr: "le la les des est une pas que vous je tu il elle nous dans pour qui sur avec ce mais pas c'est j'ai qu'il être très oui non",
  es: "el la los las que de en un una no es por con para su se lo como pero más yo tú está qué muy sí bien aquí",
  it: "il lo la gli che di un una non è per con sono mi ti ho hai ma come più anche questo quello sì siamo cosa",
  pt: "o os as que de em um uma não é por com para se eu você está mas como mais muito sim bem aqui isso nós também",
  nl: "de het een en van dat ik je niet is op te zijn met voor maar er ook nog wat dit hij ze wij u ja nee",
  ro: "și de la în cu nu este pe să un o că mai dar ce eu tu el ea noi sunt am ai pentru dacă acum da",
  pl: "nie się to jest że na w i z do co jak ale tak ja ty on ona mnie tylko przez dla już czy go mi",
  cs: "se je na to že ne a v s o z do já ty on ona jak ale tak jsem jsi byl jen už co nebo",
  sk: "sa je na to že nie a v s o z do ja ty on ona ako ale tak som si bol len už čo alebo",
  hr: "je se na da ne ja ti on ona mi smo su sam si što kako ali samo već ovo to za od",
  sl: "je se na da ne jaz ti on ona mi smo so sem si kaj kako ampak samo že to za od",
  hu: "a az és nem hogy egy is ez van meg de én te ő mi csak már vagy mit ki igen",
  tr: "bir bu ve ne için ben sen o biz var yok değil çok da de mi evet hayır ama ile gibi daha",
  sv: "och det att i en är som på av för med inte jag du han hon vi den har ett men så vad",
  da: "og det at i en er som på af for med ikke jeg du han hun vi den har et men så hvad",
  no: "og det at i en er som på av for med ikke jeg du han hun vi den har et men så hva",
  fi: "ja on ei että se hän minä sinä me te he mutta kun niin kuin tai oli olen ole mitä",
  id: "yang dan di itu ini dengan untuk tidak dari dia saya kamu kita ada apa akan ke juga",
  et: "ja ei on see ma sa ta me te nad mis et aga kui mida olen oled oli pole siis kas seda mind sind nüüd väga või ka siin",
  vi: "là và của tôi bạn anh em không có này đó cho với một những đã sẽ được người cô ông chúng ta họ gì thì mà cái đi biết",
  sq: "në dhe është një për nuk që të me nga po jam ti unë ai ajo ne ju ata çfarë si por këtë kjo kam ke mirë do se",
  lt: "ir yra tai aš tu jis ji mes jūs ne kad su iš į bet kaip kas ką ar jau tik man tau čia labai buvo nėra",
  is: "að og ég það er ekki þú við sem hann hún þetta en til af var hvað mig þig mér þér já nei svo bara eða um hef",
  lv: "un ir es tu viņš viņa mēs jūs ne ka ar no uz bet kā kas ko vai jau tikai man tev šeit ļoti bija nav tas",
};

/** Languages written in Cyrillic letters. */
export const CYRILLIC_WORDS: Record<string, string> = {
  bg: "да не се че на съм ще това какво той тя аз ти мога има няма беше си ми го ги ни ви със от за но като вече",
  ru: "что это как он она мы вы ты меня тебя нет его её был была было просто уже все не на в и я с то но",
  uk: "що це як він вона ми ви ти мене тебе ні його але був була було тільки вже все не на в і я з то",
  sr: "је се на да не ја ти он она ми смо су сам си шта како али само већ ово то за од",
  mk: "е се на да не јас ти тој таа ние сме се сум си што како но само веќе ова тоа за од",
};

/** Languages the letters alone nearly give away; the words tell a right decoding from a wrong one. */
export const SCRIPT_WORDS: Record<string, string> = {
  el: "και το να δεν είναι θα με σε που τι για από στο την της του των ένα μια αυτό μου σου εγώ εσύ ναι όχι τον τα",
  he: "את לא אני זה של על מה הוא היא אתה כן עם יש אין גם רק כל אבל אם לי לך שלי טוב",
  ar: "في من على ما لا هذا هذه أن إلى أنا أنت هو هي كان مع عن هل لم لقد كل نعم يا",
  fa: "که را این است از به من تو او ما در با نه چه آن هم برای یک اما بله خوب می",
};
