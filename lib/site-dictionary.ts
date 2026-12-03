export type SiteLang = 'dk' | 'en';

type Nested = { [key: string]: string | Nested };

const en: Nested = {
  common: {
    bookRide: 'Book a ride',
    bookNow: 'Book now',
    denmark: 'Denmark',
    upToPassengers: 'Up to {n} passengers',
  },
  home: {
    heroTitleA: 'Your taxi,',
    heroTitleB: 'on demand.',
    heroSub:
      'Transparent fares, licensed drivers and instant bookings across {city} — day and night.',
    startingFare: 'starting fare · no hidden fees',
    m247: '24/7 dispatch',
    mFrom: 'From {price}',
    mLicensed: 'Licensed & screened drivers',
    mSecure: 'Secure card · PayPal · Revolut · crypto',
    mCall: 'Call {phone}',
    waTitle: 'Book via WhatsApp',
    waSub: 'Our bot is available 24/7',
    waDesc: 'Scan the code or tap below to book your ride through our WhatsApp bot.',
    waOpen: 'Open WhatsApp',
    howEyebrow: 'How it works',
    howTitle: 'From tap to taxi in three steps',
    step1Title: 'Book in seconds',
    step1Desc:
      'Enter your pickup and destination — get an instant, upfront fare before you confirm.',
    step2Title: 'Track your driver',
    step2Desc:
      'Watch your taxi approach on a live map with real-time updates from pickup to drop-off.',
    step3Title: 'Pay your way',
    step3Desc: 'Settle by card, PayPal, Revolut or crypto — secure, encrypted and receipted.',
    whyEyebrow: 'Why {brand}',
    whyTitle: 'A service you can rely on',
    feat1Title: 'Licensed drivers',
    feat1Desc:
      'Every partner driver is screened, licensed and held to a strict service standard.',
    feat2Title: 'Secure by design',
    feat2Desc: 'Encrypted payments and verified accounts on every single trip.',
    feat3Title: 'Always available',
    feat3Desc: 'Rides dispatched 24/7. Office support {start}–{end} daily.',
    fleetEyebrow: 'Our fleet',
    fleetTitle: 'The right ride for every trip',
    fleetCta: 'Book your ride',
    newsEyebrow: 'Latest',
    newsTitle: 'News & updates',
    ctaEyebrow: 'Ready when you are',
    ctaTitle: 'Book your next ride in under a minute.',
    callUs: 'Call us',
    email: 'Email',
    location: 'Location',
    hours: 'Hours',
    hoursValue: '{start} – {end} office · 24/7 dispatch',
  },
  pricing: {
    heroTitleA: 'Clear fares.',
    heroTitleB: 'No surprises.',
    heroSub:
      'Your fare is calculated from distance and time — shown upfront before you book. Two simple rates, day and night.',
    ratesEyebrow: 'Base rates',
    ratesTitle: 'Two rates, fully transparent',
    dayRate: 'Day rate',
    dayRange: '06:00 – 18:00',
    nightRate: 'Evening & holidays',
    nightRange: '18:00 – 06:00 & holidays',
    startingPrice: 'Starting price',
    perKm: 'Per kilometer',
    perMin: 'Per minute',
    exampleNote:
      'Example: a {km} km, {min} min daytime trip costs around {price} in a standard vehicle.',
    vehiclesEyebrow: 'Vehicle types',
    vehiclesTitle: 'Example fares by vehicle',
    vehiclesSub: 'What a {km} km, {min} min trip costs with each vehicle type.',
    upToSeats: 'Up to {n} seats',
    day: 'Day',
    night: 'Night',
    specialsEyebrow: 'Special periods',
    specialsTitle: 'Upcoming special rates',
    specialsSub:
      'During these periods the special rates apply instead of the regular day/night rates.',
    until: 'until',
    start: 'Start',
    perKmShort: 'Per km',
    perMinShort: 'Per min',
    ctaTitle: 'Know your fare before you book.',
    ctaSub: 'Transparent rates, no hidden fees. Book online in under a minute or call us directly.',
  },
  footer: {
    tagline:
      'Transparent taxi service across {city}. Licensed drivers, upfront fares and secure payments — day and night.',
    explore: 'Explore',
    linkHome: 'Home',
    linkBook: 'Book a ride',
    linkPricing: 'Pricing',
    linkFaq: 'FAQ',
    linkContact: 'Contact',
    linkTerms: 'Terms',
    linkPrivacy: 'Privacy',
    contact: 'Contact',
    officeHours: 'Office {start} – {end} · 24/7 dispatch',
    rights: 'All rights reserved.',
  },
  login: {
    title: 'Login',
    userLogin: 'User Login',
    partnerLogin: 'Partner Company Login',
    email: 'Email',
    password: 'Password',
    username: 'Username',
    emailRequired: 'Email is required',
    passwordRequired: 'Password is required',
    usernameRequired: 'Username is required',
    loggingIn: 'Logging in...',
    loginBtn: 'Login',
    loginFailed: 'Login failed',
    noAccount: "Don't have an account?",
    createOne: 'Create one',
  },
  register: {
    title: 'Create Account',
    emailLabel: 'Email Address',
    passwordLabel: 'Password (minimum 8 characters)',
    firstName: 'First Name',
    lastName: 'Last Name',
    phone: 'Phone Number',
    address: 'Address',
    addressPlaceholder: 'Enter your address',
    termsText:
      'I confirm that I am at least 15 years old and I have read and agree to the {terms}.',
    termsLink: 'site rules and terms',
    creating: 'Creating Account...',
    createBtn: 'Create Account',
    registerFailed: 'Registration failed',
    unexpectedError: 'Unexpected error while registering',
  },
};

const dk: Nested = {
  common: {
    bookRide: 'Bestil en tur',
    bookNow: 'Bestil nu',
    denmark: 'Danmark',
    upToPassengers: 'Op til {n} passagerer',
  },
  home: {
    heroTitleA: 'Din taxa,',
    heroTitleB: 'på forespørgsel.',
    heroSub:
      'Gennemsigtige priser, licenserede chauffører og øjeblikkelige bookinger i hele {city} — dag og nat.',
    startingFare: 'startpris · ingen skjulte gebyrer',
    m247: '24/7 udkald',
    mFrom: 'Fra {price}',
    mLicensed: 'Licenserede og godkendte chauffører',
    mSecure: 'Sikker kort · PayPal · Revolut · krypto',
    mCall: 'Ring {phone}',
    waTitle: 'Bestil via WhatsApp',
    waSub: 'Vores bot er tilgængelig 24/7',
    waDesc: 'Scan koden eller tryk nedenfor for at bestille din tur via vores WhatsApp-bot.',
    waOpen: 'Åbn WhatsApp',
    howEyebrow: 'Sådan fungerer det',
    howTitle: 'Fra tap til taxa i tre trin',
    step1Title: 'Book på sekunder',
    step1Desc:
      'Indtast afhentning og destination — få en øjeblikkelig, forudbestemt pris, før du bekræfter.',
    step2Title: 'Følg din chauffør',
    step2Desc:
      'Se din taxa nærme sig på et livekort med realtidsopdateringer fra afhentning til ankomst.',
    step3Title: 'Betal på din måde',
    step3Desc:
      'Betal med kort, PayPal, Revolut eller krypto — sikkert, krypteret og med kvittering.',
    whyEyebrow: 'Hvorfor {brand}',
    whyTitle: 'En service, du kan stole på',
    feat1Title: 'Licenserede chauffører',
    feat1Desc:
      'Alle samarbejdende chauffører er godkendt, licenseret og underlagt en streng servicestandard.',
    feat2Title: 'Sikkerhed i fokus',
    feat2Desc: 'Krypterede betalinger og verificerede konti på hver eneste tur.',
    feat3Title: 'Altid tilgængelig',
    feat3Desc: 'Ture udsendes døgnet rundt. Kontorsupport {start}–{end} dagligt.',
    fleetEyebrow: 'Vores vognpark',
    fleetTitle: 'Den rette tur til enhver rejse',
    fleetCta: 'Bestil din tur',
    newsEyebrow: 'Seneste',
    newsTitle: 'Nyheder og opdateringer',
    ctaEyebrow: 'Klar, når du er',
    ctaTitle: 'Bestil din næste tur på under et minut.',
    callUs: 'Ring til os',
    email: 'E-mail',
    location: 'Placering',
    hours: 'Åbningstider',
    hoursValue: '{start} – {end} kontor · 24/7 udkald',
  },
  pricing: {
    heroTitleA: 'Klare priser.',
    heroTitleB: 'Ingen overraskelser.',
    heroSub:
      'Din pris beregnes ud fra distance og tid — vist på forhånd, før du bestiller. To enkle takster, dag og nat.',
    ratesEyebrow: 'Grundtakster',
    ratesTitle: 'To takster, fuldstændig gennemsigtige',
    dayRate: 'Dagtakst',
    dayRange: '06:00 – 18:00',
    nightRate: 'Aften og helligdage',
    nightRange: '18:00 – 06:00 og helligdage',
    startingPrice: 'Startpris',
    perKm: 'Pr. kilometer',
    perMin: 'Pr. minut',
    exampleNote:
      'Eksempel: en {km} km, {min} min dagtur koster omkring {price} i et standardkøretøj.',
    vehiclesEyebrow: 'Køretøjstyper',
    vehiclesTitle: 'Eksempelpriser pr. køretøj',
    vehiclesSub: 'Hvad en {km} km, {min} min tur koster med hver køretøjstype.',
    upToSeats: 'Op til {n} sæder',
    day: 'Dag',
    night: 'Nat',
    specialsEyebrow: 'Særlige perioder',
    specialsTitle: 'Kommende særlige takster',
    specialsSub:
      'I disse perioder gælder særtaksterne i stedet for de almindelige dag-/nattakster.',
    until: 'indtil',
    start: 'Start',
    perKmShort: 'Pr. km',
    perMinShort: 'Pr. min',
    ctaTitle: 'Kend din pris, før du bestiller.',
    ctaSub:
      'Gennemsigtige takster, ingen skjulte gebyrer. Bestil online på under et minut, eller ring direkte til os.',
  },
  footer: {
    tagline:
      'Gennemsigtig taxaservice i hele {city}. Licenserede chauffører, forudbestemte priser og sikre betalinger — dag og nat.',
    explore: 'Udforsk',
    linkHome: 'Hjem',
    linkBook: 'Bestil en tur',
    linkPricing: 'Priser',
    linkFaq: 'FAQ',
    linkContact: 'Kontakt',
    linkTerms: 'Vilkår',
    linkPrivacy: 'Privatlivspolitik',
    contact: 'Kontakt',
    officeHours: 'Kontor {start} – {end} · 24/7 udkald',
    rights: 'Alle rettigheder forbeholdes.',
  },
  login: {
    title: 'Log ind',
    userLogin: 'Kundelogin',
    partnerLogin: 'Partner-login',
    email: 'E-mail',
    password: 'Adgangskode',
    username: 'Brugernavn',
    emailRequired: 'E-mail er påkrævet',
    passwordRequired: 'Adgangskode er påkrævet',
    usernameRequired: 'Brugernavn er påkrævet',
    loggingIn: 'Logger ind...',
    loginBtn: 'Log ind',
    loginFailed: 'Log ind mislykkedes',
    noAccount: 'Har du ikke en konto?',
    createOne: 'Opret en',
  },
  register: {
    title: 'Opret konto',
    emailLabel: 'E-mailadresse',
    passwordLabel: 'Adgangskode (minimum 8 tegn)',
    firstName: 'Fornavn',
    lastName: 'Efternavn',
    phone: 'Telefonnummer',
    address: 'Adresse',
    addressPlaceholder: 'Indtast din adresse',
    termsText:
      'Jeg bekræfter, at jeg er mindst 15 år gammel og har læst og accepterer {terms}.',
    termsLink: 'sidens regler og vilkår',
    creating: 'Opretter konto...',
    createBtn: 'Opret konto',
    registerFailed: 'Registrering mislykkedes',
    unexpectedError: 'Uventet fejl under registrering',
  },
};

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export function makeT(lang: SiteLang): TranslateFn {
  const dict = lang === 'en' ? en : dk;
  return (key, vars) => {
    const parts = key.split('.');
    let v: any = dict;
    for (const p of parts) v = v?.[p];
    let s = typeof v === 'string' ? v : key;
    if (vars) {
      for (const [k, val] of Object.entries(vars)) {
        s = s.split(`{${k}}`).join(String(val));
      }
    }
    return s;
  };
}

export function readClientLang(): SiteLang {
  if (typeof document === 'undefined') return 'dk';
  const m = document.cookie.match(/(?:^|;\s*)lang=(dk|en)(?:;|$)/);
  return m ? (m[1] as SiteLang) : 'dk';
}
