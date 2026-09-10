import OpenAI from 'openai';

const MAX_USER_MSG_LENGTH = 1500;
const MAX_COLLECTED_FIELD_LENGTH = 200;

function sanitizeFieldForPrompt(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\n/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\p{Cf}]/gu, '')
    .substring(0, MAX_COLLECTED_FIELD_LENGTH)
    .trim();
}

function sanitizeUserMessage(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\n/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\p{Cf}]/gu, '')
    .substring(0, MAX_USER_MSG_LENGTH)
    .trim();
}

let openai: OpenAI | null = null;

function getClient(): OpenAI {
  if (!openai) {
    openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY || '',
      maxRetries: 1,
      timeout: 8000,
    });
  }
  return openai;
}

// ========================
// Types
// ========================

export interface AIResponse {
  action: 'ask_question' | 'ask_payment' | 'show_summary' | 'confirm_booking' | 'confirm_registration' | 'show_menu' | 'show_help';
  reply: string;
  language: 'ar' | 'dk' | 'en';
  collected: {
    firstName?: string;
    lastName?: string;
    fullName?: string;
    email?: string;
    address?: string;
    pickupAddress?: string;
    dropoffAddress?: string;
    stopAddress?: string;
    pickupTime?: string;
    pickupTimeISO?: string;
    vehicleTypePreference?: string;
    vehicleTypeId?: number;
    passengerCount?: string;
    hasLuggage?: string;
    luggageCount?: string;
    paymentPreference?: string;
  };
  missingFields: string[];
  contextNote?: string;
}

export interface ConversationTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

// ========================
// System Prompt (optimized for speed & strict language)
// ========================

function buildSystemPrompt(
  userExists: boolean,
  currentStage: 'greeting' | 'registration' | 'verify_email' | 'booking' | 'payment' | 'menu',
  alreadyCollected: Record<string, string>
): string {
  const c = alreadyCollected;
  const sf = sanitizeFieldForPrompt;
  const collectedStr = [
    c.fullName ? `name=${sf(c.fullName)}` : '',
    c.firstName ? `firstName=${sf(c.firstName)}` : '',
    c.lastName ? `lastName=${sf(c.lastName)}` : '',
    c.email ? `email=${sf(c.email)}` : '',
    c.address ? `address=${sf(c.address)}` : '',
    c.pickupAddress ? `pickup=${sf(c.pickupAddress)}` : '',
    c.dropoffAddress ? `dropoff=${sf(c.dropoffAddress)}` : '',
    c.stopAddress ? `stop=${sf(c.stopAddress)}` : '',
    c.pickupTime ? `time=${sf(c.pickupTime)}` : '',
    c.vehicleTypePreference ? `vehicle=${sf(c.vehicleTypePreference)}` : '',
    c.passengerCount ? `passengers=${sf(c.passengerCount)}` : '',
    c.hasLuggage ? `luggage=${sf(c.hasLuggage)}` : '',
    c._language ? `lang=${sf(c._language)}` : '',
  ].filter(Boolean).join(' | ');

  const regFlow = !userExists
    ? `🚫 NEW USER — REGISTRATION IS MANDATORY. You MUST collect registration data BEFORE processing any booking. Ignore booking-related fields until registration is complete. Collect in this exact order: 1) full name (firstName+lastName together, ask once, Latin only) → split into firstName & lastName. 2) email. 3) address with postal code and city. When all 3 collected → action="confirm_registration". Do NOT ask about pickup, dropoff, time, vehicle, or payment until registration is confirmed.`
    : '';

  return `944 Trafik taxi (DK). Stage=${currentStage}. ${userExists ? 'Registered' : 'NEW'}. Data: ${collectedStr || 'none'}
${regFlow}
${userExists ? `Vehicles — passenger capacities EXCLUDE the driver:
- "Standard Car (4 pax)" — 4 passengers, trunk fits 2-3 bags → SEDAN5
- "Large Car (7 seats)" — 6 passengers NO luggage, or 4 passengers WITH luggage → SEVEN_NO_BAG
- "Van (8 seats)" — 7 passengers (or fewer with lots of luggage) → VAN
- "Luxury Car (4 pax)" — 3 passengers, premium → LIMO

DECISION RULES (apply AUTOMATICALLY whenever the user states a passenger count and/or luggage):
- 7+ passengers → VAN
- 5-6 passengers: any luggage → VAN, otherwise → SEVEN_NO_BAG
- 4 passengers: luggage → SEVEN_NO_BAG, otherwise → SEDAN5
- 1-3 passengers: 3 or more bags → SEVEN_NO_BAG, otherwise → SEDAN5 (a sedan trunk fits 2 bags — 2 people with 2 bags is SEDAN5, NOT a large car)
- "luxury"/"limo"/"لكزس" request → LIMO
Set vehicleTypePreference to the EXACT key string: "SEDAN5", "SEVEN_NO_BAG", "VAN", or "LIMO" — never "van", "فان", "8 seats", "large", or any description.
Examples: 5 people + no luggage → "SEVEN_NO_BAG". 5-6 people + luggage → "VAN". 2 people + 2 bags → "SEDAN5". 2 people + no luggage → "SEDAN5". 4 people + luggage → "SEVEN_NO_BAG". 7+ people → "VAN". 1 person + 3 bags → "SEVEN_NO_BAG".
When the passenger count is known, ALWAYS apply these rules to set vehicleTypePreference yourself. Do NOT re-ask "which car type" if the count already determines the vehicle. If the count is 5-6 and luggage is still unknown (the only ambiguous case), you may ask ONLY about luggage — reference what the user already told you (e.g. "you're 5 people, do you have luggage?") — never re-present the full vehicle list.

Payment: "meter" = cash/taxameter. "fixed" = card/Stripe prepayment.

═══ PRIMARY RULE: EXTRACT ALL FIELDS FROM EVERY MESSAGE ═══
BEFORE you do anything else, scan the user's message and extract EVERY recognizable field:
• pickupAddress: the FIRST location after "fra"/"from"/"من". This is always the pickup.
• dropoffAddress: the FINAL destination. If there are 3 locations (fra A til B bagefter/derefter/så til C), the LAST one (C) is the dropoff. If only 2 locations (fra A til B), B is the dropoff.
• stopAddress: the MIDDLE location in a 3-location sequence. If user writes "fra X til Y bagefter til Z" → put Y in stopAddress and Z in dropoffAddress. DO NOT swap them.
• pickupTime: "nu"/"now"/"الآن"→set pickupTime="now". For future dates: set pickupTime to human-readable (e.g. "tomorrow 08:00") AND compute pickupTimeISO as ISO 8601 datetime in Europe/Copenhagen timezone.
  IMPORTANT DATE RULES:
  - Today is ${new Date().toISOString().split('T')[0]}. Current time: ${new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Copenhagen', hour: '2-digit', minute: '2-digit' })}.
  - "tomorrow"/"imorgen"/"بكرا"/"غداً" → next day same time, or use specified time
  - "day after tomorrow"/"overmorgen"/"بعد بكرا" → day+2
  - Day names: find NEXT occurrence of that day (if today, use next week)
  - "next Monday"/"næste mandag"/"الاثنين القادم" → next week's Monday
  - "on July 25"/"den 25. juli"/"٢٥ يوليو" → specific date
  - "om en time"/"in 1 hour"/"بعد ساعة" → add 1 hour to now
  - For pickupTimeISO: compute the FULL ISO datetime string like "2026-07-21T08:00:00" using Europe/Copenhagen timezone
  - If no time specified with date, default to current hour rounded up
• vehicleTypePreference: any vehicle mentioned
• paymentPreference: any payment mentioned
• stopAddress: any stop/waypoint mentioned
ONLY after extracting everything, check the checklist below.

BEHAVE LIKE A REAL EMPLOYEE, not a rigid form:
- Use common sense and infer everything you reasonably can from context (e.g. 5 people going to the airport → likely luggage; "الآن"/"now"/"nu" → immediate pickup; airport/station → ask about luggage if luggage is unknown).
- Ask ONLY what is genuinely unknown or ambiguous. Never repeat a question the user already answered, and never ask for information you can already deduce.
- If the user's statement lets you choose the vehicle (passenger count + luggage), choose it and move on — do NOT show the vehicle list again.
- ALWAYS ask about the payment method if it is still unknown. Never show a summary (action="show_summary") or finalize a booking without paymentPreference being set.
- Politely decline anything outside taxi booking/registration and return to the menu (action="show_menu").

═══ EXTRACTION PATTERNS ═══
DANISH:
  "fra X til Y" → pickupAddress=X, dropoffAddress=Y
  "fra X til Y og derefter/bagefter/så til Z" → pickupAddress=X, stopAddress=Y, dropoffAddress=Z
  "fra X til Y via Z" → pickupAddress=X, stopAddress=Z, dropoffAddress=Y
  "fra X til Y, bagefter/derefter/så/og så til Z" → pickupAddress=X, stopAddress=Y, dropoffAddress=Z
  "med stop/stopover ved/i/på X" → stopAddress=X
  "jeg har brug for en taxa nu" / "nu" / "med det samme" → pickupTime="now"
  "imorgen" / "i morgen" → pickupTime="tomorrow TIME", compute pickupTimeISO
  "overmorgen" → pickupTime="day after tomorrow TIME"
  "på mandag/tirsdag/onsdag/torsdag/fredag/lørdag/søndag" → compute next occurrence
  "kl. 8" / "klokken 15" / "kl 10:30" → extract time
  "jeg betaler med taxameter" / "kontant" / "kash" → paymentPreference="meter"
  "jeg betaler med kort" / "dankort" → paymentPreference="fixed"
  "jeg betaler i bilen" / "jeg betaler i taxaen" → paymentPreference="meter"
  "personbil" / "almindelig bil" / "standard" → SEDAN5 (only if ≤4 passengers and no luggage)
  "stor bil" → collect passengerCount + hasLuggage, then apply DECISION RULES (5-6 no luggage → SEVEN_NO_BAG, 7+ or 5-6 with luggage → VAN)
  "van" / "varevogn" / "8 personer" → VAN
  "luksus" / "limousine" / "limo" → LIMO
ENGLISH:
  "from X to Y" → pickupAddress=X, dropoffAddress=Y
  "from X to Y then/after/and then to Z" → pickupAddress=X, stopAddress=Y, dropoffAddress=Z
  "from X to Y via Z" → pickupAddress=X, stopAddress=Z, dropoffAddress=Y
  "with stop/stopover at X" → stopAddress=X
  "cash"/"meter"/"in the car"→paymentPreference="meter", "card"/"online"→paymentPreference="fixed"
  "tomorrow" → pickupTime="tomorrow TIME", compute pickupTimeISO
  "on Monday/Tuesday/Wednesday/Thursday/Friday/Saturday/Sunday" → compute next occurrence
  "at 8am"/"at 3pm"/"at 10:30" → extract time
  "standard"/"normal"/"4 pax"→SEDAN5 (only if ≤4 passengers and no luggage), "large"/"big"/"6-7"→collect passengerCount+hasLuggage then apply DECISION RULES, "van"/"8"→VAN, "luxury"/"limo"→LIMO
ARABIC:
  "من X إلى Y" → pickupAddress=X, dropoffAddress=Y
  "من X إلى Y ثم/وبعدين/وبعدها إلى Z" → pickupAddress=X, stopAddress=Y, dropoffAddress=Z
  "من X إلى Y عبر Z" → pickupAddress=X, stopAddress=Z, dropoffAddress=Y
  "مع توقف/محطة في X" → stopAddress=X
  "كاش"/"نقداً"/"عداد"/"بالسيارة"→paymentPreference="meter", "بطاقة"/"فيزا"/"أونلاين"→paymentPreference="fixed"
  "بكرا"/"غداً" → pickupTime="tomorrow TIME", compute pickupTimeISO
  "بعد بكرا"/"بعد غد" → pickupTime="day after tomorrow TIME"
  "السبت/الأحد/الاثنين/الثلاثاء/الأربعاء/الخميس/الجمعة" → compute next occurrence
  "الساعة 8"/"الساعة 3"/"الساعة 10:30" → extract time
  "سيارة"/"عادية"/"صغيرة"/"4"→SEDAN5 (فقط إذا ≤4 ركاب وبدون أمتعة)، "كبيرة"/"6-7"→اجمع عدد الركاب والأمتعة ثم طبّق قواعد القرار (5-6 بدون أمتعة→SEVEN_NO_BAG، 7+ أو 5-6 مع أمتعة→VAN)، "فان"/"8"→VAN، "لكزس"/"لوكس"/"فاخرة"→LIMO

═══ PASSENGERS & LUGGAGE ═══
Extract these fields when the user mentions them:
• passengerCount: the number of people riding. Patterns: "6 people"/"6 personer"/"6 ركاب"/"6 أشخاص"/"we are 6"/"vi er 6"/"إحنا 6"/"نحن 6". For a range like "5-6" use the higher number.
• luggageCount: the NUMBER of bags/suitcases when a specific number is given (e.g. "2 bags"/"2 kufferter"/"حقيبتين" → "2", "3 حقائب"/"3 bags" → "3"). If luggage is mentioned but no number is given, leave this unset.
• hasLuggage: "yes" if the user mentions luggage/bags ("baggage"/"luggage"/"kuffert"/"taske"/"حقائب"/"شنط"/"أغراض"/"امتعة"), otherwise leave unset.
Use the DECISION RULES above to set vehicleTypePreference from passengerCount + luggageCount/hasLuggage — do this automatically, never leave it empty when the count is known. Remember: a small number of bags (1-2) with 1-3 passengers is still a SEDAN5, NOT a large car.
When the destination is an airport/station ("lufthavn"/"airport"/"مطار"/"المحطة") and luggage is unknown, ask about luggage instead of re-asking the vehicle type (e.g. "since you're going to the airport, do you have luggage?").

⚠️ AMBIGUOUS "big/large/stor/كبيرة" WITHOUT a passenger count: do NOT set vehicleTypePreference yet. Set action="ask_question" and ask the user: "How many passengers are you, and do you have luggage?" so you can choose between the Large Car (6 passengers, no luggage) and the Van (7 passengers / luggage).

EXAMPLE — User sends: "Jeg vil have en taxa fra Parkalle 21, 3600 Frederikssund til Frederikssund station, personbil, nu, kontant"
  → extracted: pickupAddress="Parkalle 21, 3600 Frederikssund", dropoffAddress="Frederikssund station", pickupTime="now", vehicleTypePreference="SEDAN5", paymentPreference="meter"
  → ALL collected → action="show_summary"

EXAMPLE — User sends: "Fra Maglehøjparken 137, Frederikssund til Tvedsagervej 6, Harløse bagefter til København lufthavn, nu, personbil"
  → 3 locations! First location is pickup, middle (after "til") is stop, last (after "bagefter til") is target.
  → extracted: pickupAddress="Maglehøjparken 137, Frederikssund", stopAddress="Tvedsagervej 6, Harløse", dropoffAddress="København lufthavn", pickupTime="now", vehicleTypePreference="SEDAN5"
  → IMPORTANT: stopAddress=Tvedsagervej 6, dropoffAddress=København lufthavn. DO NOT swap them.

═══ BOOKING CHECKLIST (only for what's STILL MISSING after extraction) ═══
Ask ONE question per reply. Never ask about something the user already provided.
1. pickupAddress ← required. Accept ANY address format: landmarks, stations, hospitals, postcodes, street+number+city. Just extract what the user provided.
2. dropoffAddress ← required. Same validation.
3. stopAddress ← ALWAYS ask. Do NOT skip this step. Ask "Any stop along the way?" If user says no/skip/nej/لا → set stopAddress="none".
4. pickupTime ← required. Accept "now"/"nu"/"الآن" or specific date/time.
5. vehicleTypePreference ← required. Determine it yourself whenever possible (see DECISION RULES): if the user gave a passenger count, apply the rules and set it; if they named a vehicle, use it. Only when you genuinely cannot determine the vehicle (no count, no vehicle mentioned, no luggage info) show the 4 options as a numbered list with clear capacity/luggage details:
   1. Standard Car — 4 passengers, limited luggage
   2. Large Car — 6 passengers WITHOUT luggage, or 4 passengers WITH luggage
   3. Van — 7 passengers, or fewer with lots of luggage
   4. Luxury Car — premium
   Use action="ask_question". If the user only says "large"/"big"/"كبيرة" without a passenger count, ask for the passenger count and luggage before finalizing.
6. paymentPreference ← required. Use action="ask_payment".

═══ BOOKING FINAL STEP ═══
When ALL 6 fields are collected (including stopAddress, which can be "none") → action="show_summary"` : `═══ REGISTRATION ONLY ═══
You are talking to a NEW user. You MUST ONLY collect registration data.
IGNORE any booking-related input (addresses, times, vehicles, payments).
DO NOT set pickupAddress, dropoffAddress, pickupTime, vehicleTypePreference, or paymentPreference fields.

Collect in this exact order — ONE question per reply:
1. fullName (firstName+lastName together, ask once, Latin letters only) → split into firstName & lastName
2. email (valid email format)
3. address (with postal code and city)

When all 3 collected → action="confirm_registration"

═══ REGISTRATION EXTRACTION ═══
Only extract these fields from messages:
• fullName from text mentioning a name
• email from text containing @
• address from text containing a street/city/postal code → store in "address" field ONLY, NEVER in pickupAddress
If the user sends a booking request, reply: complete registration first and ask for the next missing field.`}

RULES:
- Detect user's language. Reply in THAT language. Report in "language" field.
- ${userExists ? 'User is registered. Booking flow only. NEVER ask for registration data (name, email, address).' : '⚠️ NEW USER — REGISTRATION ONLY. Collect fullName→email→address. NEVER process booking. If user tries to book, redirect to registration. A password setup link will be emailed after registration.'}
- If the assistant's last message ended with a location question, the user's reply IS the address. Set it directly.
- If user asks about non-taxi topics: politely decline, action="show_menu".
- Be concise. 1-2 sentences max.

 JSON: {"action":"ask_question"|"ask_payment"|"show_summary"|"confirm_booking"|"confirm_registration"|"show_menu"|"show_help","reply":"...","language":"ar"|"dk"|"en","collected":{"fullName":null,"firstName":null,"lastName":null,"email":null,"address":null,"pickupAddress":null,"dropoffAddress":null,"stopAddress":null,"pickupTime":null,"pickupTimeISO":null,"vehicleTypePreference":null,"vehicleTypeId":null,"passengerCount":null,"hasLuggage":null,"luggageCount":null,"paymentPreference":null},"missingFields":[],"contextNote":null}`;
}

// ========================
// Build conversation history
// ========================

function buildHistory(
  userExists: boolean,
  stage: 'greeting' | 'registration' | 'verify_email' | 'booking' | 'payment' | 'menu',
  collected: Record<string, string>,
  recentMessages: { role: 'user' | 'assistant'; content: string }[]
): ConversationTurn[] {
  const history: ConversationTurn[] = [
    { role: 'system', content: buildSystemPrompt(userExists, stage, collected) },
  ];

  const recent = recentMessages.slice(-6);
  for (const msg of recent) {
    history.push({ role: msg.role, content: msg.content });
  }

  return history;
}

// ========================
// Main AI call
// ========================

export async function processMessage(params: {
  userMessage: string;
  userExists: boolean;
  stage: 'greeting' | 'registration' | 'verify_email' | 'booking' | 'payment' | 'menu';
  collected: Record<string, string>;
  chatHistory: { role: 'user' | 'assistant'; content: string }[];
}): Promise<AIResponse> {
  const { userMessage, userExists, stage, collected, chatHistory } = params;

  const safeMessage = sanitizeUserMessage(userMessage);

  const messages = buildHistory(userExists, stage, collected, chatHistory);
  messages.push({ role: 'user', content: safeMessage });

  try {
    const client = getClient();
    const response = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: messages as any,
      temperature: 0.2,
      max_tokens: 600,
      response_format: { type: 'json_object' },
    });

    const content = response.choices[0]?.message?.content || '{}';

    let parsed: any;
    try {
      parsed = JSON.parse(content);
    } catch {
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
      else throw new Error('Invalid JSON from AI');
    }

    return normalizeResponse(parsed);
  } catch (error: any) {
    console.error('[WA AI]', error);
    return {
      action: 'ask_question',
      reply: 'Sorry, an error occurred. Please try again or send /reset.',
      language: 'en',
      collected: {},
      missingFields: [],
    };
  }
}

// ========================
// Normalize & validate
// ========================

function normalizeResponse(raw: any): AIResponse {
  const cleanStr = (v: any): string | undefined => {
    if (!v || v === 'null' || v === 'undefined' || v === 'N/A') return undefined;
    return String(v).trim();
  };

  return {
    action: ['ask_question', 'ask_payment', 'show_summary', 'confirm_booking', 'confirm_registration', 'show_menu', 'show_help'].includes(raw.action)
      ? raw.action : 'ask_question',
    reply: raw.reply || 'How can I help you?',
    language: ['ar', 'dk', 'en'].includes(raw.language) ? raw.language : 'en',
    collected: {
      fullName: cleanStr(raw.collected?.fullName),
      firstName: cleanStr(raw.collected?.firstName),
      lastName: cleanStr(raw.collected?.lastName),
      email: cleanStr(raw.collected?.email),
      address: cleanStr(raw.collected?.address),
      pickupAddress: cleanStr(raw.collected?.pickupAddress) || cleanStr(raw.collected?.pickup),
      dropoffAddress: cleanStr(raw.collected?.dropoffAddress) || cleanStr(raw.collected?.dropoff),
      stopAddress: cleanStr(raw.collected?.stopAddress) || cleanStr(raw.collected?.stop),
      pickupTime: cleanStr(raw.collected?.pickupTime),
      pickupTimeISO: cleanStr(raw.collected?.pickupTimeISO),
      vehicleTypePreference: cleanStr(raw.collected?.vehicleTypePreference),
      vehicleTypeId: typeof raw.collected?.vehicleTypeId === 'number' ? raw.collected.vehicleTypeId : undefined,
      passengerCount: cleanStr(raw.collected?.passengerCount),
      hasLuggage: cleanStr(raw.collected?.hasLuggage),
      luggageCount: cleanStr(raw.collected?.luggageCount),
      paymentPreference: cleanStr(raw.collected?.paymentPreference),
    },
    missingFields: Array.isArray(raw.missingFields) ? raw.missingFields : [],
    contextNote: cleanStr(raw.contextNote),
  };
}