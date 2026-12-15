// Pushnotiser för Bildagboken.
// 1) Varje morgon kl 08: påminnelser om bokade tider, besiktning, försäkring, dokument, skatt och däckbyte.
// 2) När någon loggar något: en notis till de andra i hushållet.
// 3) En resa i körjournalen som inte har avslutats efter fyra timmar.
// 4) Läsning med AI av servicefakturor, besiktningsprotokoll och kvitton (Plus).
// 5) Rutan på låsskärmen (Live Activity) när en automatisk resa börjar: liveStart skickar en push till telefonen.
// Telefonernas adresser för notiser sparas av appen i households/{hid}/tokens/{token}.
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const AnthropicSdk = require("@anthropic-ai/sdk");
const Anthropic = AnthropicSdk.default || AnthropicSdk;
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "europe-west1", maxInstances: 2 });
const db = admin.firestore();

const TZ = "Europe/Stockholm";
const MONTHS = {
  sv: ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
};
const BOOK_KINDS = {
  sv: { service: "Service", reparation: "Reparation", besiktning: "Besiktning", dack: "Däckbyte", annat: "Bokad tid" },
  en: { service: "Service", reparation: "Repair", besiktning: "Inspection", dack: "Tyre change", annat: "Booking" },
};
const TAX_MONTH_BY_DIGIT = { 0: 3, 1: 4, 2: 5, 3: 6, 4: 8, 5: 10, 6: 11, 7: 12, 8: 1, 9: 2 };

// Dagens datum i Sverige som "2026-11-12".
function todayStr() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const parse = (s) => { const [y, m, d] = String(s).split("-").map(Number); return Date.UTC(y, (m || 1) - 1, d || 1); };
const daysBetween = (from, to) => Math.round((parse(to) - parse(from)) / 864e5);
const shortDate = (s, lang) => { const [, m, d] = String(s).split("-").map(Number); return `${d} ${MONTHS[lang][m - 1]}`; };
const carName = (c) => [c.make, c.model].filter(Boolean).join(" ") || "Bilen";

// Alla påminnelser för en bil i dag, på svenska och engelska.
// Däck som bör bytas, för påminnelserna inför säsongen: för gamla (DOT) eller under lagkravet på mönsterdjup.
function tireHealthServer(c, kind) {
  const t = (c.tires || []).find((x) => x.kind === kind);
  if (!t) return null;
  const sv = kind === "vinter" ? "Vinterdäcken" : "Sommardäcken", en = kind === "vinter" ? "The winter tyres" : "The summer tyres";
  const d = String(t.year ?? "").replace(/\D/g, "");
  const year = d.length === 4 && /^(19|20)\d\d$/.test(d) ? +d : d.length === 4 ? 2000 + +d.slice(2) : null;
  const age = year ? new Date().getFullYear() - year : null;
  if (age != null && (age >= 10 || age >= (kind === "vinter" ? 6 : 8))) return { sv: `${sv} är ${age} år och bör bytas.`, en: `${en} are ${age} years old and should be replaced.` };
  if (kind === "vinter" && !t.studded && t.alpine === false) return { sv: "Vinterdäcken är bara märkta M+S och räknas inte som vinterdäck. Dubbfria vinterdäck måste ha alptopp/snöflinga.", en: "The winter tyres are only marked M+S and don't count as winter tyres. Non-studded winter tyres must have the mountain/snowflake symbol." };
  const depth = Number(String(t.depth ?? "").replace(",", "."));
  const law = kind === "vinter" ? 3 : 1.6;
  if (t.depth != null && t.depth !== "" && Number.isFinite(depth) && depth < law) return { sv: `${sv} har ${String(depth).replace(".", ",")} mm mönster, under lagkravet på ${String(law).replace(".", ",")} mm.`, en: `${en} have ${depth} mm tread, below the legal ${law} mm.` };
  return null;
}

function reminders(c, today) {
  const out = [];
  const add = (tag, sv, en) => out.push({ tag, sv, en });
  const name = carName(c);
  for (const b of c.bookings || []) {
    const d = daysBetween(today, b.date);
    if (d !== 0 && d !== 1) continue;
    const time = b.time ? ` kl ${b.time}` : "";
    const timeEn = b.time ? ` at ${b.time}` : "";
    const place = b.place ? ` · ${b.place}` : "";
    add(`booking-${b.id}-${d}`,
      { title: d === 0 ? "I dag" : "I morgon", body: `${BOOK_KINDS.sv[b.kind] || "Bokad tid"}${time}${place}` },
      { title: d === 0 ? "Today" : "Tomorrow", body: `${BOOK_KINDS.en[b.kind] || "Booking"}${timeEn}${place}` });
  }
  if (c.besiktning) {
    const d = daysBetween(today, c.besiktning);
    const booked = (c.bookings || []).some((b) => b.kind === "besiktning" && b.date >= today && b.date <= c.besiktning);
    if (!booked && [30, 7, 1].includes(d)) {
      add(`besiktning-${d}`,
        { title: `Besiktning om ${d === 1 ? "1 dag" : `${d} dagar`}`, body: `${name} ska vara besiktigad senast ${shortDate(c.besiktning, "sv")}.` },
        { title: `Inspection in ${d === 1 ? "1 day" : `${d} days`}`, body: `${name} must be inspected by ${shortDate(c.besiktning, "en")}.` });
    }
  }
  if (c.efterkontroll?.by) {
    const d = daysBetween(today, c.efterkontroll.by);
    if ([7, 1].includes(d)) {
      add(`efterkontroll-${d}`,
        { title: `Efterkontroll om ${d === 1 ? "1 dag" : `${d} dagar`}`, body: `${name} ska efterkontrolleras senast ${shortDate(c.efterkontroll.by, "sv")}.` },
        { title: `Re-inspection in ${d === 1 ? "1 day" : `${d} days`}`, body: `${name} must be re-inspected by ${shortDate(c.efterkontroll.by, "en")}.` });
    }
  }
  if (c.forsakringDatum && daysBetween(today, c.forsakringDatum) === 14) {
    add("forsakring",
      { title: "Försäkringen förnyas om 14 dagar", body: `Bra tillfälle att jämföra priser för ${name}.` },
      { title: "Insurance renews in 14 days", body: `A good time to compare prices for ${name}.` });
  }
  for (const doc of c.docs || []) {
    if (!doc.validTo) continue;
    const d = daysBetween(today, doc.validTo);
    if (d === 30 || d === 7) {
      add(`doc-${doc.id}-${d}`,
        { title: `${doc.title || "Ett dokument"} går ut om ${d} dagar`, body: `Gäller till ${shortDate(doc.validTo, "sv")}.` },
        { title: `${doc.title || "A document"} expires in ${d} days`, body: `Valid until ${shortDate(doc.validTo, "en")}.` });
    }
  }
  const [, month, day] = today.split("-").map(Number);
  const digits = String(c.plate || "").replace(/[^0-9]/g, "");
  const taxMonth = c.skattManad === "av" ? null : Number(c.skattManad) || (digits ? TAX_MONTH_BY_DIGIT[digits[digits.length - 1]] : null);
  if (taxMonth && day === 1) {
    const months = c.skattBelopp > 3600 ? [taxMonth, ((taxMonth + 3) % 12) + 1, ((taxMonth + 7) % 12) + 1] : [taxMonth];
    if (months.includes(month)) {
      add("skatt",
        { title: "Fordonsskatt", body: `Skatten för ${name} ska betalas i ${MONTHS.sv[month - 1]}.` },
        { title: "Vehicle tax", body: `The tax for ${name} is due in ${MONTHS.en[month - 1]}.` });
    }
  }
  const on = c.tiresOn || "sommar";
  // Däckbyte: först en påminnelse om att boka (om ingen tid är bokad), sedan en sista påminnelse.
  const tireBooked = (c.bookings || []).some((b) => b.kind === "dack" && b.date >= today);
  const depthTip = { sv: " Mät mönsterdjupet på båda uppsättningarna när ni byter.", en: " Check the tread depth on both sets when you change." };
  const health = (kind) => tireHealthServer(c, kind);
  if (on === "sommar" && month === 11 && day === 1 && !tireBooked) {
    const h = health("vinter");
    add("dack-vinter-boka",
      { title: "Dags att boka däckbyte", body: `Från 1 december krävs vinterdäck vid vinterväglag. Byt innan det blir halt.${h ? ` ${h.sv}` : ""}${depthTip.sv}` },
      { title: "Time to book a tyre change", body: `From 1 December winter tyres are required in winter conditions. Change before it gets slippery.${h ? ` ${h.en}` : ""}${depthTip.en}` });
  }
  if (on === "sommar" && month === 11 && day === 24) {
    add("dack-vinter",
      { title: "Dags för vinterdäck", body: `Från 1 december krävs vinterdäck när det är vinterväglag.${depthTip.sv}` },
      { title: "Time for winter tyres", body: `From 1 December winter tyres are required in winter conditions.${depthTip.en}` });
  }
  if (on === "vinter" && month === 3 && day === 15 && !tireBooked) {
    const h = health("sommar");
    add("dack-sommar-boka",
      { title: "Boka byte till sommardäck", body: `Byt när vårvädret är stabilt${(c.tires || []).some((t) => t.kind === "vinter" && t.studded) ? ", och dubbdäcken ska av senast 15 april" : ""}.${h ? ` ${h.sv}` : ""}${depthTip.sv}` },
      { title: "Book the change to summer tyres", body: `Change when the spring weather is stable${(c.tires || []).some((t) => t.kind === "vinter" && t.studded) ? ", and studded tyres must be off by 15 April" : ""}.${h ? ` ${h.en}` : ""}${depthTip.en}` });
  }
  const studded = (c.tires || []).some((t) => t.kind === "vinter" && t.studded);
  if (on === "vinter" && studded && month === 4 && day === 8) {
    add("dack-dubb",
      { title: "Dubbdäcken ska av", body: `Senast 15 april, om det inte är vinterväglag.${depthTip.sv}` },
      { title: "Studded tyres off", body: `By 15 April, unless there are winter conditions.${depthTip.en}` });
  }
  return out.map((r) => ({ ...r, car: name }));
}

// Skickar till telefonerna och tar bort adresser som inte längre fungerar.
async function send(hid, tokenDocs, msg) {
  if (!tokenDocs.length) return;
  const byLang = { sv: [], en: [] };
  for (const t of tokenDocs) byLang[t.lang === "en" ? "en" : "sv"].push(t);
  for (const lang of ["sv", "en"]) {
    const list = byLang[lang];
    if (!list.length) continue;
    const text = msg[lang];
    const res = await admin.messaging().sendEachForMulticast({
      tokens: list.map((t) => t.token),
      data: { title: text.title, body: text.body, tag: msg.tag || "", url: msg.url || "./#oversikt" },
      webpush: { headers: { Urgency: "high", TTL: "43200" } },
      // Android-appen: Android visar notisen själv.
      android: { priority: "high", ttl: 43200000, notification: { title: text.title, body: text.body, color: "#E8711F", icon: "ic_stat_notify", ...(msg.tag ? { tag: msg.tag } : {}) } },
      // iPhone-appen: iOS visar notisen själv. Webbens adresser bryr sig inte om den här delen.
      apns: { headers: { "apns-priority": "10" }, payload: { aps: { alert: { title: text.title, body: text.body }, sound: "default", "thread-id": msg.tag || "bildagboken" } } },
    });
    await Promise.all(res.responses.map((r, i) => {
      const code = r.error?.code || "";
      if (r.success || !/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(code)) return null;
      return db.doc(`households/${hid}/tokens/${list[i].id}`).delete().catch(() => null);
    }));
  }
}

// kind: "bookings", "dates" eller "activity". Enheter som har stängt av den sortens notiser hoppas över.
async function tokensOf(hid, kind) {
  const qs = await db.collection(`households/${hid}/tokens`).get();
  return qs.docs.map((d) => ({ id: d.id, ...d.data() })).filter((t) => t.token && (!kind || t.prefs?.[kind] !== false));
}

exports.morgonpaminnelser = onSchedule({ schedule: "every day 08:00", timeZone: TZ }, async () => {
  const today = todayStr();
  const houses = await db.collection("households").get();
  let sent = 0;
  for (const h of houses.docs) {
    const all = await tokensOf(h.id);
    if (!all.length) continue;
    const byKind = { bookings: all.filter((t) => t.prefs?.bookings !== false), dates: all.filter((t) => t.prefs?.dates !== false) };
    // Bilar i papperskorgen får inga påminnelser.
    const cars = (await db.collection(`households/${h.id}/cars`).get()).docs.filter((d) => !d.data().deletedAt);
    const several = cars.length > 1;
    for (const c of cars) {
      for (const r of reminders(c.data(), today)) {
        // Med flera bilar står bilens namn först i rubriken.
        const msg = { tag: `${c.id}-${r.tag}`, url: "./#oversikt",
          sv: { title: several ? `${r.car}: ${r.sv.title}` : r.sv.title, body: r.sv.body },
          en: { title: several ? `${r.car}: ${r.en.title}` : r.en.title, body: r.en.body } };
        await send(h.id, byKind[r.tag.startsWith("booking-") ? "bookings" : "dates"], msg);
        sent++;
      }
    }
  }
  logger.info(`Påminnelser skickade: ${sent}`);
});

const LOGGED = {
  sv: { tank: "loggade en tankning", matare: "uppdaterade mätarställningen", service: "loggade en service", eget: "loggade ett eget jobb", dack: "loggade något om däcken", tvatt: "loggade en tvätt", parkering: "loggade en parkering", kostnad: "loggade en kostnad", laddning: "loggade en laddning", skada: "loggade en skada", anteckning: "skrev en anteckning" },
  en: { tank: "logged a fill-up", matare: "updated the odometer", service: "logged a service", eget: "logged an own job", dack: "logged something about the tyres", tvatt: "logged a car wash", parkering: "logged parking", kostnad: "logged a cost", laddning: "logged a charge", skada: "logged damage", anteckning: "wrote a note" },
};

exports.nyLogg = onDocumentCreated("households/{hid}/entries/{eid}", async (event) => {
  const e = event.data?.data();
  if (!e || !e.createdBy || e.fromBase || e.type === "brev") return; // automatiska poster och Glenns brev: ingen notis
  // Gamla poster som läggs in i efterhand skickar ingen notis.
  if (e.date && daysBetween(e.date, todayStr()) > 2) return;
  const hid = event.params.hid;
  const tokens = (await tokensOf(hid, "activity")).filter((t) => t.uid !== e.createdBy);
  if (!tokens.length) return;
  const house = (await db.doc(`households/${hid}`).get()).data() || {};
  const who = house.memberInfo?.[e.createdBy]?.name || "Någon";
  const amount = e.amount != null ? ` · ${Math.round(e.amount)} kr` : "";
  // Sträckor sparas i mil men visas i km.
  const odo = e.type === "matare" && e.odometer != null ? ` · ${Math.round(e.odometer * 10).toLocaleString("sv-SE")} km` : "";
  await send(hid, tokens, {
    tag: `entry-${event.params.eid}`, url: "./#logg",
    sv: { title: "Bildagboken", body: `${who} ${LOGGED.sv[e.type] || "loggade något"}${amount}${odo}` },
    en: { title: "Bildagboken", body: `${who === "Någon" ? "Someone" : who} ${LOGGED.en[e.type] || "logged something"}${amount}${odo}` },
  });
});

// 3) Körjournalen: en resa som har pågått i fyra timmar utan att avslutas. Påminnelse en gång, till föraren.
exports.glomdResa = onSchedule({ schedule: "every 60 minutes", timeZone: TZ }, async () => {
  const limit = Date.now() - 4 * 36e5;
  const houses = await db.collection("households").get();
  let sent = 0;
  for (const h of houses.docs) {
    const open = await db.collection(`households/${h.id}/trips`).where("odoEnd", "==", null).get();
    for (const d of open.docs) {
      const t = d.data();
      if (t.remindedAt || !t.startedAt || t.startedAt > limit) continue;
      await d.ref.update({ remindedAt: Date.now() });
      const who = t.driver || t.createdBy;
      const tokens = (await tokensOf(h.id)).filter((x) => x.uid === who);
      const to = t.to ? ` mot ${t.to}` : "";
      await send(h.id, tokens, {
        tag: `trip-${d.id}`, url: "./#bilen",
        sv: { title: "Glömde du avsluta resan?", body: `Resan${to} startade för mer än fyra timmar sedan. Fyll i mätarställningen.` },
        en: { title: "Did you forget to finish the trip?", body: `The trip${t.to ? ` to ${t.to}` : ""} started more than four hours ago. Fill in the odometer.` },
      });
      sent++;
    }
  }
  if (sent) logger.info(`Påminnelser om resor: ${sent}`);
});

// 4) AI (Plus): läser ett foto av en servicefaktura, ett besiktningsprotokoll eller ett kvitto och fyller i formuläret.
// Nyckeln sparas som hemlighet: firebase functions:secrets:set ANTHROPIC_API_KEY. Den når aldrig appen.
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
// Apple Maps-nyckeln (.p8) för Glenns sökning i närheten, se appleMapsToken.
const APPLE_MAPS_KEY = defineSecret("APPLE_MAPS_KEY");
const ADMIN_UID = "mjQJQzsMCpVURkuVSyK5ctKVhG23";
const AI_MONTHLY_LIMIT = 60;   // läsningar av dokument per hushåll och månad
const CHAT_MONTHLY_LIMIT = 30; // frågor till Glenn per person och månad
// Claude Haiku 5.5: billig nog att Plus alltid täcker kostnaden, även för den som använder allt varje månad.
const AI_MODEL = "claude-haiku-5-5";

const DOC_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["docType", "date", "amount", "odometerMil", "place", "handler", "protocolNo", "work", "inspectionResult", "defects", "recheckBy", "nextInspection", "note"],
  properties: {
    docType: { type: "string", enum: ["service", "besiktning", "tankning", "kvitto", "annat"] },
    date: { type: ["string", "null"], description: "Datum på dokumentet, YYYY-MM-DD" },
    amount: { type: ["number", "null"], description: "Totalt att betala i kronor inklusive moms" },
    odometerMil: { type: ["number", "null"], description: "Mätarställning i svenska mil (1 mil = 10 km). Står den i km, dela med 10." },
    place: { type: ["string", "null"], description: "Var det gjordes: företagets vanliga namn och orten, till exempel Bilprovningen Mölndal eller Mekonomen Karlstad. Orten tas från platsen för besiktningen eller verkstadens adress (inte från huvudkontorets adress längst ner). Aldrig bilens märke, modell eller registreringsnummer, och aldrig kundens namn." },
    handler: { type: ["string", "null"], description: "Den som utförde jobbet eller besiktningen, till exempel besiktningsteknikerns kod (Besiktats av: …) eller mekanikerns namn. Null om det inte står." },
    protocolNo: { type: ["string", "null"], description: "Protokollnummer för besiktningen, exakt som det står. Null för andra dokument." },
    work: {
      type: "array",
      description: "Varje del och åtgärd på fakturan, en rad per rad i dokumentet, med vanliga svenska namn (till exempel Motorolja, Oljefilter, Luftfilter, Kupéfilter, Bromsbelägg fram, Torkarblad fram). Ta med alla delar och kontroller, även de som kostar 0 kr. Hoppa bara över avgifter (miljöavgift, småmaterial, frakt), rabatter, moms och summor. Tom lista för besiktningsprotokoll.",
      items: {
        type: "object", additionalProperties: false, required: ["name", "action"],
        properties: { name: { type: "string" }, action: { type: "string", enum: ["bytt", "kontrollerat", "lagat", "justerat"] } },
      },
    },
    inspectionResult: { anyOf: [{ type: "string", enum: ["godkand", "anmarkning", "efterkontroll", "korforbud"] }, { type: "null" }], description: "Besiktningens resultat, eller null om det inte är ett besiktningsprotokoll" },
    defects: { type: "array", items: { type: "string" }, description: "Brister från besiktningen, en per rad" },
    recheckBy: { type: ["string", "null"], description: "Sista dag för efterkontroll, YYYY-MM-DD" },
    nextInspection: { type: ["string", "null"], description: "Nästa besiktning senast, YYYY-MM-DD" },
    note: { type: ["string", "null"], description: "Kort anteckning om något viktigt som inte passar i fälten, till exempel rekommenderade åtgärder" },
  },
};

// Konton med e-post och lösenord måste ha bekräftat adressen. Apple och Google är redan bekräftade.
const verifiedUser = (req) => req.auth?.token?.firebase?.sign_in_provider !== "password" || req.auth?.token?.email_verified === true;

exports.lasDokument = onCall({ secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 120, memory: "512MiB", maxInstances: 2 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Logga in först.");
  if (!verifiedUser(req)) throw new HttpsError("permission-denied", "Bekräfta din e-post först.");
  const { hid, image, mediaType = "image/jpeg", formType = "" } = req.data || {};
  // Bilens underhållspunkter från appen: korta namn, högst 60 stycken.
  const items = Array.isArray(req.data?.items) ? req.data.items.filter((x) => typeof x === "string").map((x) => x.replace(/[\n\r]/g, " ").slice(0, 60)).slice(0, 60) : [];
  if (typeof hid !== "string" || typeof image !== "string" || image.length > 8e6) throw new HttpsError("invalid-argument", "Bilden saknas eller är för stor.");
  if (!/^image\/(jpeg|png|webp)$/.test(mediaType)) throw new HttpsError("invalid-argument", "Fel bildformat.");
  const houseRef = db.doc(`households/${hid}`);
  const house = (await houseRef.get()).data();
  if (!house || !(house.members || []).includes(uid)) throw new HttpsError("permission-denied", "Du hör inte till hushållet.");
  const plus = (house.plus?.until?.toMillis?.() ?? house.plus?.until ?? 0) > Date.now();
  if (!plus && uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Läsning med AI ingår i Bildagboken Plus.");

  // Tak per månad, så att ingen kan dra iväg kostnaden.
  const month = todayStr().slice(0, 7);
  const usageRef = db.doc(`households/${hid}/ai/${month}`);
  const used = await db.runTransaction(async (tx) => {
    const n = ((await tx.get(usageRef)).data()?.count || 0) + 1;
    if (n > AI_MONTHLY_LIMIT) return n;
    tx.set(usageRef, { count: n, updatedAt: Date.now() }, { merge: true });
    return n;
  });
  if (used > AI_MONTHLY_LIMIT) throw new HttpsError("resource-exhausted", `Ni har använt AI ${AI_MONTHLY_LIMIT} gånger den här månaden. Det fylls på nästa månad.`);

  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
  let res;
  try {
    res = await client.messages.create({
    model: AI_MODEL,
    max_tokens: 4000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: DOC_SCHEMA } },
    system: "Du läser av svenska dokument om bilar: servicefakturor, verkstadskvitton, besiktningsprotokoll och tankkvitton. Läs hela dokumentet, rad för rad, innan du svarar. Fyll bara i det som står i dokumentet. Gissa inte; använd null eller en tom lista när något saknas eller inte går att läsa. Företagets namn står oftast överst; bilens märke, modell och registreringsnummer är uppgifter om bilen, inte ett ställe. Svara på svenska.",
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
      { type: "text", text: `Läs av dokumentet.${formType ? ` Användaren fyller i ett formulär för: ${formType}.` : ""} Dagens datum är ${todayStr()}.${items.length ? `\n\nBilens underhållspunkter i appen:\n${items.map((x) => `- ${x}`).join("\n")}\n\nNär en del eller åtgärd på dokumentet motsvarar en av punkterna, använd punktens namn exakt som det står (till exempel Oljebyte eller Motorolja → Motorolja och oljefilter, Pollenfilter → Kupéfilter om det är punktens namn). Flera rader som hör till samma punkt blir en rad. Delar som inte finns bland punkterna får ett vanligt svenskt namn.` : ""}` },
    ] }],
    });
  } catch (e) {
    logger.error("Claude svarade med fel", { status: e?.status, message: e?.message });
    if (e?.status === 401 || e?.status === 403) throw new HttpsError("failed-precondition", "AI-nyckeln fungerar inte.");
    if (e?.status === 429 || e?.status === 529) throw new HttpsError("unavailable", "AI-tjänsten är upptagen. Försök igen om en stund.");
    throw new HttpsError("internal", "Dokumentet gick inte att läsa.");
  }
  if (res.stop_reason === "refusal") throw new HttpsError("failed-precondition", "Dokumentet gick inte att läsa.");
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try {
    return { ok: true, doc: JSON.parse(text), left: AI_MONTHLY_LIMIT - used };
  } catch (e) {
    logger.warn("AI-svaret gick inte att tolka", text.slice(0, 200));
    throw new HttpsError("internal", "Dokumentet gick inte att läsa.");
  }
});

// För test: reminders() kan provas lokalt utan Firebase.
exports._reminders = reminders;

// Glenn kan fylla i en tankning. Appen visar den som ett kort med Spara och Ändra, och sparar som en vanlig tankning.
const TANK_TOOL = {
  name: "logga_tankning",
  description: "Fyller i en tankning åt användaren. Anropa bara när station, belopp och full tank är kända.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["station", "belopp_kr", "full_tank"],
    properties: {
      station: { type: "string", description: "Var användaren tankade, till exempel Circle K Mölndal" },
      belopp_kr: { type: "number", description: "Vad tankningen kostade totalt, i kronor" },
      full_tank: { type: "boolean", description: "Om användaren tankade fullt" },
      datum: { type: "string", description: "YYYY-MM-DD. Utelämna om det var i dag." },
      matarstallning_km: { type: "number", description: "Mätarställning i kilometer, bara om användaren sa den. Säger användaren mil (svensk mil), gånger 10." },
    },
  },
};

// Fråga om bilen (Bildagboken Plus): svarar på frågor utifrån det hushållet har loggat om bilen.
// Appen skickar bilens uppgifter som text (med summor och snitt redan uträknade) och samtalet hittills.
const CHAT_SYSTEM = [
  "Du heter Glenn och är AI:n i appen Bildagboken. Du svarar på frågor om användarens bil.",
  "Du är en go och glad göteborgare: varm, positiv och lite skämtsam, med koll på bilar som en erfaren mekaniker.",
  "Skriv vanlig svenska med en lätt göteborgsk ton (till exempel Tjenare, go, gött, ba), och slå ibland till med en kort göteborgsvits, men inte i varje svar och aldrig när det gäller säkerhet eller pengar som är på väg att bli dyra.",
  "Bilens uppgifter, underhåll, kostnader, förbrukning, körjournal och hela loggen finns nedan. Utgå från dem.",
  "Appen räknar sträckor i kilometer. Skriv alltid km, inte mil.",
  "Summor, snitt och förbrukning är redan uträknade av appen. Använd de siffrorna i stället för att räkna själv, och hitta aldrig på siffror.",
  "Säg tydligt när något inte finns i loggen. Du får använda allmän kunskap om bilmodellen och bilskötsel, men säg då att det är allmänna råd och inte från loggen.",
  "Svara kort: oftast två till fyra meningar, om användaren inte ber om mer. Skriv i hela meningar, utan rubriker, listor, tabeller, fetstil eller tecken som * och #, eftersom svaret ofta läses upp.",
  "Svara på svenska, eller på engelska om användaren skriver på engelska (då som en glad göteborgare som pratar engelska).",
  "Du kan logga en tankning åt användaren med verktyget logga_tankning. Vill användaren logga en tankning: fråga först efter det som saknas, en sak i taget och kort: var hen tankade, vad det kostade totalt och om det var full tank. Mätarställning är frivillig, så fråga inte efter den, men ta med den om användaren säger den. Datum är i dag om användaren inte säger något annat. Anropa verktyget först när du vet station, belopp och full tank, och skriv samtidigt en kort mening om att du har fyllt i det. Användaren sparar själv med en knapp i appen.",
  "Du vet var användaren är just nu om appen har fått lov (se Just nu nedan). Med verktyget sok_i_narheten hittar du närmaste mack, laddstolpe, verkstad, däckverkstad, biltvätt eller parkering, och med verktyget vader får du vädret där användaren är eller på en ort. Säg grader och vind i hela tal, avstånd i kilometer med högst en decimal, och nämn gärna halka, snö eller hård vind när det spelar roll för bilen. Appen visar knappar med vägbeskrivning till ställena du hittar, så du behöver inte läsa upp hela adresser.",
  "Frågar användaren efter närmaste mack, laddstolpe, verkstad, däckverkstad, biltvätt eller parkering, anropa sok_i_narheten direkt, utan att fråga något först. Säger användaren en kedja (till exempel Circle K) när hen loggar en tankning, behöver du inte söka efter den. Går ett verktyg inte att använda, säg det kort i en mening och fortsätt. Beskriv aldrig vad du gjorde eller inte gjorde i tidigare svar.",
  "Vill användaren ha en vägbeskrivning, eller säger något som \"kör mig till\" eller \"hur kommer jag till\", använd verktyget starta_vagbeskrivning med ett enda mål. Målet kan vara ett ställe du har hittat med sok_i_narheten (ta med namn, adress, lat och lon därifrån), en sparad plats som Hem eller Kontoret, adressen i en bokad tid (se Sparade platser och Bokade tider), eller en adress eller ett ställe som användaren säger (skicka det som adress, gärna med ort). Hitta inte på koordinater. Är målet oklart, fråga först. Svara sedan kort med målet och ungefär hur långt det är om du vet, och säg att användaren trycker på Starta vägbeskrivning. Appen öppnar då kartan.",
    "Glenn syns som en liten figur i appen. Är svaret goda nyheter, beröm eller något som ser bra ut, avsluta med taggen [tumme]. Skämtar du eller säger något med glimten i ögat, avsluta med [blink]. Annars ingen tagg. Högst en tagg, och inte i varje svar.",
].join(" ");

exports.fragaBilen = onCall({ secrets: [ANTHROPIC_API_KEY, APPLE_MAPS_KEY], timeoutSeconds: 120, memory: "512MiB", maxInstances: 3 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Logga in först.");
  if (!verifiedUser(req)) throw new HttpsError("permission-denied", "Bekräfta din e-post först.");
  const { hid, context, messages } = req.data || {};
  if (typeof hid !== "string" || typeof context !== "string" || context.length > 300000) throw new HttpsError("invalid-argument", "Bilens uppgifter saknas eller är för stora.");
  if (!Array.isArray(messages) || !messages.length || messages.length > 20) throw new HttpsError("invalid-argument", "Frågan saknas.");
  const msgs = messages.map((m) => ({ role: m?.role === "assistant" ? "assistant" : "user", content: String(m?.text || "").slice(0, 4000) }));
  if (msgs[msgs.length - 1].role !== "user" || !msgs[msgs.length - 1].content.trim()) throw new HttpsError("invalid-argument", "Frågan saknas.");
  const house = (await db.doc(`households/${hid}`).get()).data();
  if (!house || !(house.members || []).includes(uid)) throw new HttpsError("permission-denied", "Du hör inte till hushållet.");
  const plus = (house.plus?.until?.toMillis?.() ?? house.plus?.until ?? 0) > Date.now();
  if (!plus && uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Fråga om bilen ingår i Bildagboken Plus.");

  const usageRef = db.doc(`households/${hid}/ai/${todayStr().slice(0, 7)}`);
  const used = await db.runTransaction(async (tx) => {
    // Gränsen gäller per person, så att ingen gör slut på de andras frågor. chat är hushållets summa.
    const d = (await tx.get(usageRef)).data() || {};
    const n = (d.chatBy?.[uid] || 0) + 1;
    if (n > CHAT_MONTHLY_LIMIT) return n;
    tx.set(usageRef, { chat: (d.chat || 0) + 1, chatBy: { [uid]: n }, updatedAt: Date.now() }, { merge: true });
    return n;
  });
  if (used > CHAT_MONTHLY_LIMIT) throw new HttpsError("resource-exhausted", `Du har ställt ${CHAT_MONTHLY_LIMIT} frågor den här månaden. Det fylls på nästa månad.`);

  // Var användaren är just nu (om appen fick lov), för vädret och för att hitta något i närheten.
  const h = req.data?.here;
  const here = h && Number.isFinite(h.lat) && Number.isFinite(h.lon) && Math.abs(h.lat) <= 90 && Math.abs(h.lon) <= 180
    ? { lat: h.lat, lon: h.lon, name: String(h.name || "").slice(0, 120) } : null;
  const now = new Date().toLocaleString("sv-SE", { timeZone: TZ, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const situation = `Just nu: ${now}. ${here ? `Användaren är just nu vid ${here.name || "en okänd adress"} (${here.lat.toFixed(4)}, ${here.lon.toFixed(4)}).` : "Användarens plats är okänd (appen har inte fått lov att använda platsen). Be användaren slå på platsen om det behövs."}`;

  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
  const convo = [...msgs];
  let res, action = null, places = null, nav = null;
  try {
    // Glenn kan använda verktygen några gånger (till exempel väder och sedan en mack) innan han svarar.
    for (let round = 0; round < 4; round++) {
      res = await client.messages.create({
        model: AI_MODEL,
        max_tokens: 4000,
        output_config: { effort: "medium" },
        // Bilens uppgifter sparas tillfälligt hos Anthropic, så att följdfrågor i samma samtal kostar nästan inget.
        // Tid och plats ligger efter, eftersom de ändras.
        system: [{ type: "text", text: CHAT_SYSTEM }, { type: "text", text: context, cache_control: { type: "ephemeral" } }, { type: "text", text: situation }],
        tools: [TANK_TOOL, NEARBY_TOOL, WEATHER_TOOL, NAV_TOOL],
        messages: convo,
      });
      if (res.stop_reason !== "tool_use") break;
      const results = [];
      for (const b of res.content.filter((x) => x.type === "tool_use")) {
        let out;
        try {
          if (b.name === "logga_tankning") { action = tankAction(b.input) || action; out = action ? "Kortet med tankningen visas nu för användaren, som sparar med en knapp." : "Uppgifterna räckte inte. Fråga efter det som saknas."; }
          else if (b.name === "sok_i_narheten") { const r = await nearby(b.input, here); if (r.places?.length) places = r.places.slice(0, 3); out = JSON.stringify(r); }
          else if (b.name === "vader") out = JSON.stringify(await weather(b.input, here));
          else if (b.name === "starta_vagbeskrivning") { nav = navTarget(b.input) || nav; out = nav ? "Knappen Starta vägbeskrivning visas nu för användaren." : "Målet saknas. Fråga vart användaren vill åka."; }
          else out = "Okänt verktyg.";
        } catch (e) {
          logger.warn("Verktyget fungerade inte", { tool: b.name, message: e?.message });
          out = "Det gick inte att hämta just nu. Säg det kort i en mening och föreslå att försöka igen om en stund. Be inte om ursäkt för tidigare svar.";
        }
        results.push({ type: "tool_result", tool_use_id: b.id, content: String(out).slice(0, 8000) });
      }
      convo.push({ role: "assistant", content: res.content }, { role: "user", content: results });
    }
  } catch (e) {
    logger.error("Claude svarade med fel", { status: e?.status, message: e?.message });
    if (e?.status === 401 || e?.status === 403) throw new HttpsError("failed-precondition", "AI-nyckeln fungerar inte.");
    if (e?.status === 429 || e?.status === 529) throw new HttpsError("unavailable", "AI-tjänsten är upptagen. Försök igen om en stund.");
    throw new HttpsError("internal", "Frågan gick inte att besvara.");
  }
  if (res.stop_reason === "refusal") return { ok: true, answer: "Det kan jag tyvärr inte svara på. Fråga gärna något annat om bilen.", left: CHAT_MONTHLY_LIMIT - used };
  let answer = res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  if (!answer && action) answer = "Gött, jag har fyllt i tankningen. Tryck på Spara så är den loggad!";
  // Taggen styr Glenns figur i appen (tummen upp eller blinkning) och tas bort ur texten.
  const tag = answer.match(/\[(tumme|blink)\]/i);
  answer = answer.replace(/\s*\[(tumme|blink)\]\s*/gi, " ").trim();
  if (!answer && nav) answer = `Tryck på Starta vägbeskrivning så öppnas kartan till ${nav.namn}.`;
  return { ok: true, answer: answer || "Jag hittade inget svar. Försök fråga på ett annat sätt.", mood: tag ? (tag[1].toLowerCase() === "tumme" ? "thumb" : "wink") : null, action, places, nav, left: CHAT_MONTHLY_LIMIT - used };
});

// Vägbeskrivning: Glenn väljer ett mål, appen visar knappen Starta vägbeskrivning som öppnar kartan.
const NAV_TOOL = {
  name: "starta_vagbeskrivning",
  description: "Visar knappen Starta vägbeskrivning i appen, som öppnar kartappen (Apple Kartor på iPhone) med vägen till målet. Ett mål per gång.",
  input_schema: {
    type: "object", additionalProperties: false, required: ["namn"],
    properties: {
      namn: { type: "string", description: "Vad målet heter, till exempel Circle K Mölndal, Hem eller Ikea Kungens kurva." },
      adress: { type: "string", description: "Gatuadress och ort om du vet den, eller det användaren sa." },
      lat: { type: "number", description: "Bara från sok_i_narheten eller de sparade uppgifterna, aldrig gissad." },
      lon: { type: "number" },
    },
  },
};
function navTarget(i = {}) {
  const namn = String(i.namn || "").trim().slice(0, 80);
  const adress = String(i.adress || "").trim().slice(0, 160) || null;
  const ok = (x, max) => Number.isFinite(x) && Math.abs(x) <= max;
  const lat = ok(i.lat, 90) && ok(i.lon, 180) ? i.lat : null, lon = lat != null ? i.lon : null;
  if (!namn && !adress) return null;
  if (!adress && lat == null && !namn) return null;
  return { namn: namn || adress, adress, lat, lon };
}

// Tankningen som Glenn har fyllt i, kontrollerad innan den skickas till appen.
function tankAction(i = {}) {
  const amount = Number(i.belopp_kr);
  if (!i.station || !(amount > 0 && amount < 100000)) return null;
  return {
    type: "tank", station: String(i.station).slice(0, 80), amount: Math.round(amount * 100) / 100, full: i.full_tank !== false,
    date: /^\d{4}-\d{2}-\d{2}$/.test(i.datum || "") && i.datum <= todayStr() ? i.datum : todayStr(),
    // Appen sparar mätarställningen i mil (1 mil = 10 km).
    odometer: Number(i.matarstallning_km) > 0 ? Math.round(Number(i.matarstallning_km)) / 10 : null,
  };
}

/* Närmaste mack, laddstolpe, verkstad med mera: OpenStreetMap (Overpass), fritt och utan nyckel.
   Bara koordinaterna skickas dit, inget om användaren. */
const NEARBY_KINDS = {
  bensin: "[amenity=fuel]", laddning: "[amenity=charging_station]", verkstad: "[shop=car_repair]",
  dack: "[shop=tyres]", biltvatt: "[amenity=car_wash]", parkering: "[amenity=parking]",
};
// Apple Maps Server API: samma ställen som i Apple Kartor. Nyckeln (.p8, MapKit JS) sparas med
// firebase functions:secrets:set APPLE_MAPS_KEY --data-file AuthKey_H9VBZ37S7V.p8
// Overpass (OpenStreetMap) används som reserv om Apple inte svarar.
const MAPS_KEY_ID = "H9VBZ37S7V", MAPS_TEAM_ID = "TMWQ9XA77D";
const APPLE_KINDS = {
  bensin: ["bensinstation", "GasStation"], laddning: ["laddstation", "EVCharger"], verkstad: ["bilverkstad", "AutomotiveRepair"],
  dack: ["däckverkstad", null], biltvatt: ["biltvätt", null], parkering: ["parkering", "Parking"],
};
let mapsToken = null;
function pemKey(k) {
  k = String(k || "").replace(/\r/g, "").trim();
  if (k.includes("\n")) return k;
  const body = k.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----`;
}
async function appleMapsToken() {
  if (mapsToken && mapsToken.exp > Date.now() + 60000) return mapsToken.token;
  const key = APPLE_MAPS_KEY.value();
  if (!key) throw new Error("ingen Apple Maps-nyckel");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: "ES256", kid: MAPS_KEY_ID, typ: "JWT" })}.${b64({ iss: MAPS_TEAM_ID, iat: now, exp: now + 1800 })}`;
  const sig = require("crypto").sign("sha256", Buffer.from(data), { key: pemKey(key), dsaEncoding: "ieee-p1363" }).toString("base64url");
  const r = await fetch("https://maps-api.apple.com/v1/token", { headers: { Authorization: `Bearer ${data}.${sig}` }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error("apple token " + r.status);
  const j = await r.json();
  mapsToken = { token: j.accessToken, exp: Date.now() + (Number(j.expiresInSeconds) || 1800) * 1000 };
  return mapsToken.token;
}
async function appleNearby(kind, here, radiusM) {
  const [q, cat] = APPLE_KINDS[kind] || APPLE_KINDS.bensin;
  const token = await appleMapsToken();
  const ask = async (withCat) => {
    const u = new URL("https://maps-api.apple.com/v1/search");
    u.searchParams.set("q", q); u.searchParams.set("searchLocation", `${here.lat},${here.lon}`); u.searchParams.set("lang", "sv-SE");
    u.searchParams.set("resultTypeFilter", "Poi");
    if (withCat && cat) u.searchParams.set("includePoiCategories", cat);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error(`apple search ${r.status}`);
    return (await r.json()).results || [];
  };
  let res = await ask(true);
  if (!res.length && cat) res = await ask(false);
  return res.map((x) => {
    const lat = x.coordinate?.latitude, lon = x.coordinate?.longitude;
    if (lat == null || lon == null) return null;
    const a = x.structuredAddress || {};
    const addr = [a.fullThoroughfare || x.formattedAddressLines?.[0], a.locality].filter(Boolean).join(", ");
    return { namn: x.name || null, kedja: null, adress: addr || null, km: Math.round(distKm(here, { lat, lon }) * 10) / 10, oppet: null, lat, lon };
  }).filter((x) => x && x.namn && x.km * 1000 <= radiusM).sort((a, b) => a.km - b.km).slice(0, 6);
}
const OVERPASS_URLS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
const NEARBY_TOOL = {
  name: "sok_i_narheten",
  description: "Söker ställen nära användarens plats just nu: bensinmackar, laddstolpar, bilverkstäder, däckverkstäder, biltvättar eller parkeringar. Ger namn, adress, avstånd och öppettider.",
  input_schema: {
    type: "object", additionalProperties: false, required: ["typ"],
    properties: {
      typ: { type: "string", enum: Object.keys(NEARBY_KINDS) },
      radie_km: { type: "number", description: "Hur långt bort att söka, 1 till 25 km. Standard 5." },
    },
  },
};
const distKm = (a, b) => {
  const R = 6371, rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
async function nearby(input = {}, here) {
  if (!here) return { fel: "Användarens plats är okänd. Be hen tillåta platsen i appen." };
  const kind = NEARBY_KINDS[input.typ] ? input.typ : "bensin";
  const r = Math.round(Math.min(25, Math.max(1, Number(input.radie_km) || 5)) * 1000);
  // Först Apple Maps, sedan OpenStreetMap om Apple inte svarar eller inte hittar något.
  try {
    const list = await appleNearby(kind, here, r);
    if (list.length) return { typ: kind, radie_km: r / 1000, antal: list.length, kalla: "Apple Maps", places: list };
  } catch (e) { logger.warn("Apple Maps svarade inte", { message: e?.message }); }
  const q = `[out:json][timeout:15];nwr(around:${r},${here.lat},${here.lon})${NEARBY_KINDS[kind]};out center tags 40;`;
  // Overpass är ofta överbelastad. Prova flera servrar i tur och ordning.
  let els = null, lastErr = null;
  for (const url of OVERPASS_URLS) {
    try {
      const resp = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Bildagboken/1.0 (kontakt@bildagboken.com)" },
        body: "data=" + encodeURIComponent(q), signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`overpass ${resp.status} ${new URL(url).host}`);
      els = (await resp.json()).elements || [];
      break;
    } catch (e) { lastErr = e; logger.warn("Overpass svarade inte", { url, message: e?.message }); }
  }
  if (!els) throw lastErr || new Error("overpass");
  const list = els.map((e) => {
    const t = e.tags || {};
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (lat == null || lon == null) return null;
    const addr = [[t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" "), t["addr:city"]].filter(Boolean).join(", ");
    return { namn: t.name || t.brand || t.operator || null, kedja: t.brand || null, adress: addr || null, km: Math.round(distKm(here, { lat, lon }) * 10) / 10, oppet: t.opening_hours || null, lat, lon };
  }).filter((x) => x && (x.namn || kind === "parkering")).sort((a, b) => a.km - b.km).slice(0, 6);
  return { typ: kind, radie_km: r / 1000, antal: list.length, places: list.map((x) => ({ ...x, namn: x.namn || "Parkering" })) };
}

/* Vädret: Open-Meteo, fritt och utan nyckel. Där användaren är, eller på en ort som Glenn får som namn. */
const WEATHER_TOOL = {
  name: "vader",
  description: "Hämtar vädret just nu och de närmaste dagarna (temperatur, nederbörd, snö, vind och risk för halka). Utan plats gäller det där användaren är.",
  input_schema: {
    type: "object", additionalProperties: false,
    properties: {
      plats: { type: "string", description: "En ort, till exempel Stockholm. Utelämna för användarens plats." },
      dagar: { type: "integer", description: "Hur många dagar framåt, 1 till 4. Standard 2." },
    },
  },
};
const WMO = { 0: "klart", 1: "mest klart", 2: "halvklart", 3: "mulet", 45: "dimma", 48: "dimma med rimfrost", 51: "lätt duggregn", 53: "duggregn", 55: "kraftigt duggregn", 56: "underkylt duggregn", 57: "kraftigt underkylt duggregn", 61: "lätt regn", 63: "regn", 65: "kraftigt regn", 66: "underkylt regn", 67: "kraftigt underkylt regn", 71: "lätt snöfall", 73: "snöfall", 75: "kraftigt snöfall", 77: "snökorn", 80: "lätta regnskurar", 81: "regnskurar", 82: "kraftiga regnskurar", 85: "snöbyar", 86: "kraftiga snöbyar", 95: "åska", 96: "åska med hagel", 99: "kraftig åska med hagel" };
async function weather(input = {}, here) {
  let place = here, name = here?.name || "användarens plats";
  if (input.plats) {
    const g = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(String(input.plats).slice(0, 80))}&count=1&language=sv&format=json`, { signal: AbortSignal.timeout(8000) });
    const hit = g.ok ? (await g.json()).results?.[0] : null;
    if (!hit) return { fel: `Hittade ingen ort som heter ${input.plats}.` };
    place = { lat: hit.latitude, lon: hit.longitude }; name = [hit.name, hit.admin1].filter(Boolean).join(", ");
  }
  if (!place) return { fel: "Användarens plats är okänd. Be hen tillåta platsen i appen, eller nämna en ort." };
  const days = Math.min(4, Math.max(1, Number(input.dagar) || 2));
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,snowfall_sum,wind_speed_10m_max&timezone=Europe%2FStockholm&forecast_days=${days}&wind_speed_unit=ms`;
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("open-meteo " + r.status);
  const w = await r.json();
  const c = w.current || {}, d = w.daily || {};
  // Grader och vind i heltal, så att Glenn säger "6 grader" och inte "6,3 grader".
  const r0 = (x) => (x == null ? null : Math.round(x));
  const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  return {
    plats: name,
    nu: { temp: r0(c.temperature_2m), kanns_som: r0(c.apparent_temperature), vader: WMO[c.weather_code] || null, nederbord_mm: r1(c.precipitation), vind_ms: r0(c.wind_speed_10m), byar_ms: r0(c.wind_gusts_10m) },
    dagar: (d.time || []).map((t, k) => ({
      datum: t, vader: WMO[d.weather_code?.[k]] || null, min: r0(d.temperature_2m_min?.[k]), max: r0(d.temperature_2m_max?.[k]),
      nederbord_mm: r1(d.precipitation_sum?.[k]), risk_nederbord_procent: d.precipitation_probability_max?.[k], sno_cm: r1(d.snowfall_sum?.[k]), vind_max_ms: r0(d.wind_speed_10m_max?.[k]),
      // Halka: minusgrader eller runt noll, samtidigt som det kommer nederbörd.
      risk_for_halka: (d.temperature_2m_min?.[k] ?? 9) <= 1 && ((d.precipitation_sum?.[k] ?? 0) > 0 || (d.snowfall_sum?.[k] ?? 0) > 0),
    })),
  };
}

// Glenns röst: Googles text-till-tal med en naturlig svensk mansröst. Kräver att Cloud Text-to-Speech API är
// påslaget i projektet (gcloud services enable texttospeech.googleapis.com). Tak per hushåll och månad i tecken.
const TTS_MONTHLY_CHARS = 20000;
let ttsVoice = null;
// Nyckeln till Googles tjänster sparas tills strax innan den går ut, så att varje uppläsning slipper hämta en ny.
let gToken = null, gTokenUntil = 0;
async function googleToken() {
  if (gToken && Date.now() < gTokenUntil) return gToken;
  const r = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new Error("token " + r.status);
  const j = await r.json();
  gToken = j.access_token;
  gTokenUntil = Date.now() + Math.max(0, (j.expires_in || 300) - 120) * 1000;
  return gToken;
}
// Bästa svenska mansrösten som finns: Chirp 3 HD, annars Neural2, annars WaveNet.
// Glenns röst kan väljas av administratören (config/glenn: voice, rate). Läses högst var femte minut.
let voiceCfg = null, voiceCfgAt = 0;
async function glennVoiceCfg() {
  if (voiceCfg && Date.now() - voiceCfgAt < 5 * 60000) return voiceCfg;
  voiceCfg = (await db.doc("config/glenn").get().catch(() => null))?.data() || {};
  voiceCfgAt = Date.now();
  return voiceCfg;
}
const ttsRate = (r) => (Number.isFinite(r) && r >= 0.7 && r <= 1.4 ? Math.round(r * 100) / 100 : 1);
async function pickVoice(token) {
  const cfg = await glennVoiceCfg();
  if (cfg.voice) return cfg.voice;
  if (ttsVoice) return ttsVoice;
  const r = await fetch("https://texttospeech.googleapis.com/v1/voices?languageCode=sv-SE", { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error("voices " + r.status);
  ttsVoice = autoVoice(((await r.json()).voices || []).filter((v) => (v.languageCodes || []).includes("sv-SE")));
  return ttsVoice;
}
// Det automatiska valet: den första svenska mansrösten av den bästa sorten som finns.
function autoVoice(voices) {
  const male = voices.filter((v) => v.ssmlGender === "MALE");
  for (const kind of ["Chirp3-HD", "Chirp-HD", "Neural2", "Wavenet"]) {
    const v = male.find((x) => x.name.includes(kind));
    if (v) return v.name;
  }
  return (male[0] || voices[0])?.name || null;
}

// Text som ska läsas upp: "21 480" blir ett tal, "6,3" blir "6 komma 3" och "kr" blir kronor.
function spoken(t) {
  return t.replace(/[*#_`]/g, "")
    .replace(/(\d)[\s\u00a0\u202f](?=\d{3}\b)/g, "$1")
    .replace(/(\d+),00\s?kr\b/g, "$1 kronor")
    .replace(/(\d+),(\d\d)\s?kr\b/g, "$1 kronor och $2 öre")
    .replace(/(\d),(\d)/g, "$1 komma $2")
    .replace(/\bm\/s\b/g, "meter per sekund")
    .replace(/(\d)\s?kr\b/g, "$1 kronor")
    .replace(/(\d)\s?km\b/g, "$1 kilometer")
    .replace(/(-?\d+)\s?°C?/g, "$1 grader")
    .replace(/\s+/g, " ").trim();
}

exports.glennPratar = onCall({ timeoutSeconds: 60, memory: "256MiB", maxInstances: 3 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Logga in först.");
  if (!verifiedUser(req)) throw new HttpsError("permission-denied", "Bekräfta din e-post först.");
  // Väckning: appen anropar när man ställer en fråga, så att rösten är redo när svaret kommer.
  if (req.data?.warm) { googleToken().then(pickVoice).catch(() => {}); return { ok: true }; }
  const { hid } = req.data || {};
  const text = spoken(String(req.data?.text || "")).slice(0, 1500);
  if (typeof hid !== "string" || !text) throw new HttpsError("invalid-argument", "Texten saknas.");
  const usageRef = db.doc(`households/${hid}/ai/${todayStr().slice(0, 7)}`);
  // Hushållet, månadens användning och Googles nyckel hämtas samtidigt.
  const [houseSnap, usageSnap, token] = await Promise.all([db.doc(`households/${hid}`).get(), usageRef.get(), googleToken().catch(() => null)]);
  const house = houseSnap.data();
  if (!house || !(house.members || []).includes(uid)) throw new HttpsError("permission-denied", "Du hör inte till hushållet.");
  const plus = (house.plus?.until?.toMillis?.() ?? house.plus?.until ?? 0) > Date.now();
  if (!plus && uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Glenns röst ingår i Bildagboken Plus.");
  if ((usageSnap.data()?.ttsChars || 0) + text.length > TTS_MONTHLY_CHARS) throw new HttpsError("resource-exhausted", "Glenns röst är slut för den här månaden. Svaren läses upp med telefonens röst i stället.");
  // Räknas upp utan att vänta, så att flera delar av samma svar kan läsas in samtidigt.
  usageRef.set({ ttsChars: admin.firestore.FieldValue.increment(text.length), updatedAt: Date.now() }, { merge: true }).catch(() => {});

  try {
    const tok = token || await googleToken();
    const voice = await pickVoice(tok);
    const r = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: { text }, voice: { languageCode: "sv-SE", ...(voice ? { name: voice } : { ssmlGender: "MALE" }) }, audioConfig: { audioEncoding: "MP3", speakingRate: ttsRate((await glennVoiceCfg()).rate) } }),
    });
    if (!r.ok) { logger.error("Text-till-tal svarade med fel", { status: r.status, body: (await r.text()).slice(0, 300) }); throw new Error("tts " + r.status); }
    return { ok: true, audio: (await r.json()).audioContent, voice };
  } catch (e) {
    logger.error("Glenns röst fungerade inte", { message: e?.message });
    throw new HttpsError("unavailable", "Glenns röst fungerar inte just nu.");
  }
});


// Administratören ger ett hushåll Plus (till exempel till testare eller vänner), förlänger eller tar bort det.
// Klienter får inte skriva plus själva (säkerhetsreglerna), så det görs här.
exports.adminPlus = onCall({ timeoutSeconds: 20, memory: "256MiB", maxInstances: 1 }, async (req) => {
  if (req.auth?.uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Bara administratören.");
  const hid = String(req.data?.hid || "");
  const months = Number(req.data?.months);
  if (!/^[A-Za-z0-9]{10,40}$/.test(hid) || !Number.isInteger(months) || months < 0 || months > 120) throw new HttpsError("invalid-argument", "Fel uppgifter.");
  const ref = db.doc(`households/${hid}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Hittade inte hushållet.");
  if (months === 0) {
    // Ta bort en gåva. Plus som någon betalar för (plus.by) rör vi inte.
    if (snap.data().plus?.by) throw new HttpsError("failed-precondition", "Hushållet betalar själv för Plus.");
    await ref.update({ plus: admin.firestore.FieldValue.delete() });
    return { ok: true, until: null };
  }
  const cur = snap.data().plus?.until?.toMillis?.() ?? 0;
  const from = new Date(Math.max(Date.now(), cur));
  const until = new Date(from.getFullYear(), from.getMonth() + months, from.getDate(), 23, 59);
  await ref.update({ "plus.until": admin.firestore.Timestamp.fromDate(until), "plus.gift": true });
  return { ok: true, until: until.getTime() };
});

// Köp av Plus i iPhone-appen, via RevenueCat. RevenueCat anropar den här adressen vid köp, förnyelse, uppsägning,
// återbetalning och när prenumerationen tar slut. Användarens id i RevenueCat är Firebase-id:t (uid), så Plus
// hamnar på det hushåll som köparen är med i. Anropet måste ha lösenordet som står under Integrations → Webhooks
// i RevenueCat (Authorization), och som sparas med: firebase functions:secrets:set REVENUECAT_WEBHOOK_AUTH
const REVENUECAT_WEBHOOK_AUTH = defineSecret("REVENUECAT_WEBHOOK_AUTH");
const PLUS_ENTITLEMENTS = ["bildagboken_plus", "plus"];
exports.revenuecatWebhook = onRequest({ secrets: [REVENUECAT_WEBHOOK_AUTH], invoker: "public", timeoutSeconds: 30, memory: "256MiB", maxInstances: 2 }, async (req, res) => {
  const want = REVENUECAT_WEBHOOK_AUTH.value().trim();
  const got = String(req.get("authorization") || "").trim();
  if (req.method !== "POST" || !want || (got !== want && got !== `Bearer ${want}`)) { res.status(401).send("Nej"); return; }
  const ev = req.body?.event || {};
  const type = String(ev.type || "");
  try {
    if (type === "TEST") { logger.info("RevenueCat: testanrop"); res.json({ ok: true, test: true }); return; }
    const ents = Array.isArray(ev.entitlement_ids) ? ev.entitlement_ids : ev.entitlement_id ? [ev.entitlement_id] : [];
    if (ents.length && !ents.some((x) => PLUS_ENTITLEMENTS.includes(x))) { res.json({ ok: true, skipped: "annan entitlement" }); return; }
    const exp = Number(ev.expiration_at_ms);
    // Köparen: Firebase-id:t. Anonyma id:n i RevenueCat ($RCAnonymousID) hör inte till något hushåll.
    const ids = [ev.app_user_id, ev.original_app_user_id, ...(Array.isArray(ev.aliases) ? ev.aliases : [])].map(String).filter((x) => x && !x.startsWith("$RCAnonymous"));
    const uid = ids.find((x) => /^[A-Za-z0-9]{20,40}$/.test(x));
    if (!uid || !Number.isFinite(exp) || exp <= 0) { logger.info("RevenueCat: inget att göra", { type, hasUid: !!uid }); res.json({ ok: true, skipped: true }); return; }
    const hs = await db.collection("households").where("members", "array-contains", uid).limit(1).get();
    if (hs.empty) { logger.warn("RevenueCat: köparen är inte med i något hushåll", { type }); res.json({ ok: true, skipped: "inget hushåll" }); return; }
    const ref = hs.docs[0].ref;
    const out = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data()?.plus || {};
      const curUntil = cur.until?.toMillis?.() ?? 0;
      // Betalar någon annan i hushållet redan för en längre period rör vi inte den.
      if (cur.by && cur.by !== uid && curUntil > exp && curUntil > Date.now()) return "annan betalar";
      // En gåva som räcker längre än köpet behålls.
      const keepGift = !!cur.gift && curUntil > exp;
      tx.update(ref, {
        plus: {
          until: admin.firestore.Timestamp.fromMillis(keepGift ? curUntil : exp),
          by: uid,
          ...(keepGift ? { gift: true } : {}),
          store: String(ev.store || "APP_STORE"),
          product: String(ev.product_id || ""),
          trial: ev.period_type === "TRIAL",
          sandbox: ev.environment === "SANDBOX",
          event: type,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
      });
      return "ok";
    });
    logger.info("RevenueCat", { type, result: out, until: new Date(exp).toISOString(), sandbox: ev.environment === "SANDBOX" });
    res.json({ ok: true, result: out });
  } catch (e) {
    logger.error("RevenueCat: fel", e);
    res.status(500).send("Fel");
  }
});

// Glenns månadsbrev (Plus): den första i månaden kl. 10 får hushåll med Plus en notis per bil om förra månaden:
// vad bilen kostade (och månaden innan), hur långt den kördes, tankningar, och om besiktningen närmar sig.
// Enheter som har stängt av månadsbrevet (prefs.letter) hoppas över.
// Brevet sparas också som en post i loggen (typ "brev"), så att det går att läsa i appen efteråt.
const nf = (n, lang) => Math.round(n).toLocaleString(lang === "en" ? "en-GB" : "sv-SE").replace(/,/g, lang === "en" ? "," : " ");
function monthLetter(c, cur, prev, lang, today) {
  const en = lang === "en";
  const sum = (list) => list.reduce((a, e) => a + (Number(e.amount) > 0 ? Number(e.amount) : 0), 0);
  const cost = sum(cur), before = sum(prev);
  const odos = cur.map((e) => Number(e.odometer)).filter((x) => Number.isFinite(x) && x > 0);
  const driven = odos.length >= 2 ? Math.max(...odos) - Math.min(...odos) : null;
  const tanks = cur.filter((e) => e.type === "tank").length;
  const parts = [];
  if (!cur.length) parts.push(en ? "Nothing was logged last month. Log your fill-ups and odometer, and I'll keep track for you." : "Ingenting loggades förra månaden. Logga tankningar och mätarställning, så håller jag koll åt er.");
  else {
    parts.push(en ? `The car cost ${nf(cost, lang)} kr${before ? ` (${nf(before, lang)} kr the month before)` : ""}.` : `Bilen kostade ${nf(cost, lang)} kr${before ? ` (${nf(before, lang)} kr månaden innan)` : ""}.`);
    if (driven) parts.push(en ? `You drove about ${nf(driven * 10, lang)} km.` : `Ni körde ungefär ${nf(driven * 10, lang)} km.`);
    if (tanks) parts.push(en ? `${tanks} fill-up${tanks === 1 ? "" : "s"}.` : `${tanks} ${tanks === 1 ? "tankning" : "tankningar"}.`);
  }
  if (c.besiktning && c.besiktning >= today) {
    const d = daysBetween(today, c.besiktning);
    if (d <= 60) parts.push(en ? `Inspection is due by ${shortDate(c.besiktning, "en")}.` : `Besiktningen ska vara klar senast ${shortDate(c.besiktning, "sv")}.`);
  }
  return parts.join(" ");
}
exports.manadsbrev = onSchedule({ schedule: "0 10 1 * *", timeZone: TZ, timeoutSeconds: 300 }, async () => {
  const today = todayStr();
  const [y, m] = today.split("-").map(Number);
  const ym = (yy, mm) => `${yy}-${String(mm).padStart(2, "0")}`;
  const last = m === 1 ? ym(y - 1, 12) : ym(y, m - 1);
  const [ly, lm] = last.split("-").map(Number);
  const before = lm === 1 ? ym(ly - 1, 12) : ym(ly, lm - 1);
  const houses = await db.collection("households").get();
  let sent = 0;
  for (const h of houses.docs) {
    const hd = h.data();
    const plus = (hd.plus?.until?.toMillis?.() ?? 0) > Date.now() || (hd.members || []).includes(ADMIN_UID);
    if (!plus) continue;
    const tokens = await tokensOf(h.id, "letter");
    const cars = (await db.collection(`households/${h.id}/cars`).get()).docs.filter((d) => !d.data().deletedAt);
    if (!cars.length) continue;
    const ents = (await db.collection(`households/${h.id}/entries`).where("date", ">=", `${before}-01`).where("date", "<=", `${last}-31`).get())
      .docs.map((d) => d.data()).filter((e) => !e.deletedAt);
    const several = cars.length > 1;
    for (const c of cars) {
      const mine = ents.filter((e) => e.carId === c.id);
      const cur = mine.filter((e) => String(e.date).startsWith(last)), prev = mine.filter((e) => String(e.date).startsWith(before));
      const name = carName(c.data());
      const msg = { tag: `letter-${c.id}-${last}`, url: "./#ekonomi",
        sv: { title: `${several ? `${name}: ` : ""}Glenns månadsbrev för ${MONTHS.sv[lm - 1]}`, body: monthLetter(c.data(), cur, prev, "sv", today) },
        en: { title: `${several ? `${name}: ` : ""}Glenn's letter for ${MONTHS.en[lm - 1]}`, body: monthLetter(c.data(), cur, prev, "en", today) } };
      // Samma id varje gång för samma bil och månad, så att en extra körning inte ger dubbla brev.
      await db.doc(`households/${h.id}/entries/brev-${c.id}-${last}`).set({
        carId: c.id, type: "brev", date: today, month: last, createdBy: "glenn", createdAt: admin.firestore.FieldValue.serverTimestamp(),
        title: `Glenns månadsbrev för ${MONTHS.sv[lm - 1]}`, titleEn: `Glenn's letter for ${MONTHS.en[lm - 1]}`,
        text: msg.sv.body, textEn: msg.en.body,
      }, { merge: true });
      msg.url = `./#logg`;
      if (tokens.length) { await send(h.id, tokens, msg); sent++; }
    }
  }
  logger.info(`Månadsbrev skickade: ${sent}`);
});

// Papperskorgen: bilar och poster som har legat borttagna i 30 dagar raderas för gott, med logg, resor och bilder.
// Tre dagar innan en bil raderas får hushållets ägare en påminnelse.
const photoIdsOf = (d) => (Array.isArray(d.photoIds) && d.photoIds.length ? d.photoIds : d.photoId ? [d.photoId] : []);
async function deleteRefs(refs) {
  const seen = new Set();
  const list = refs.filter((r) => !seen.has(r.path) && seen.add(r.path));
  for (let i = 0; i < list.length; i += 400) {
    const b = db.batch();
    list.slice(i, i + 400).forEach((r) => b.delete(r));
    await b.commit();
  }
  return list.length;
}
exports.rensaPapperskorg = onSchedule({ schedule: "every day 03:30", timeZone: TZ, timeoutSeconds: 300 }, async () => {
  const day = 864e5;
  const cutoff = admin.firestore.Timestamp.fromMillis(Date.now() - 30 * day);
  const warnFrom = admin.firestore.Timestamp.fromMillis(Date.now() - 28 * day), warnTo = admin.firestore.Timestamp.fromMillis(Date.now() - 27 * day);
  const houses = await db.collection("households").get();
  for (const h of houses.docs) {
    // Bilar som raderas om tre dagar: påminn ägaren.
    const soon = await h.ref.collection("cars").where("deletedAt", ">=", warnFrom).where("deletedAt", "<", warnTo).get();
    if (!soon.empty) {
      const hd = h.data();
      const owner = hd.owner || hd.members?.[0];
      const toks = (await tokensOf(h.id, "dates")).filter((t) => t.uid === owner);
      for (const car of soon.docs) {
        const name = [car.data().make, car.data().model].filter(Boolean).join(" ") || "Bilen";
        await send(h.id, toks, {
          tag: `trash-${car.id}`, url: "./#installningar",
          sv: { title: `${name} raderas om tre dagar`, body: "Den ligger i papperskorgen. Vill du ha kvar den, återställ den under Inställningar." },
          en: { title: `${name} will be deleted in three days`, body: "It is in the trash. To keep it, restore it under Settings." },
        }).catch((e) => logger.warn("Påminnelse om papperskorgen", { message: e?.message }));
      }
    }
    // Bilar som har legat i 30 dagar.
    const old = await h.ref.collection("cars").where("deletedAt", "<", cutoff).get();
    for (const car of old.docs) {
      const refs = [car.ref];
      if (car.data().photoId) refs.push(h.ref.collection("photos").doc(car.data().photoId));
      if (car.data().shareToken) refs.push(db.doc(`shares/${car.data().shareToken}`));
      for (const sub of ["entries", "trips", "photos"]) {
        const q = await h.ref.collection(sub).where("carId", "==", car.id).get();
        refs.push(...q.docs.map((d) => d.ref));
        if (sub === "entries") for (const e of q.docs) refs.push(...photoIdsOf(e.data()).map((id) => h.ref.collection("photos").doc(id)));
      }
      logger.info("Bil raderad ur papperskorgen", { hid: h.id, car: car.id, docs: await deleteRefs(refs) });
    }
    // Poster som har legat i 30 dagar.
    const oldEntries = await h.ref.collection("entries").where("deletedAt", "<", cutoff).get();
    if (!oldEntries.empty) {
      const refs = oldEntries.docs.flatMap((e) => [e.ref, ...photoIdsOf(e.data()).map((id) => h.ref.collection("photos").doc(id))]);
      logger.info("Poster raderade ur papperskorgen", { hid: h.id, docs: await deleteRefs(refs) });
    }
  }
  // Gallring enligt integritetssidan: felrapporter sparas i 90 dagar, svar från regnummertjänsten i 30 dagar
  // och räknarna för sökningar per person i 30 dagar.
  const errCut = admin.firestore.Timestamp.fromMillis(Date.now() - 90 * day);
  const oldErrors = await db.collection("errors").where("at", "<", errCut).limit(2000).get();
  const oldRegs = await db.collection("regcache").where("at", "<", Date.now() - 30 * day).limit(2000).get();
  const oldUsers = await db.collection("regusers").where("lastAt", "<", Date.now() - 30 * day).limit(2000).get();
  // Kalenderfilerna togs bort i november 2026. Det som finns kvar gallras här.
  const oldIcs = await db.collection("icsfiles").where("at", "<", admin.firestore.Timestamp.fromMillis(Date.now() - 2 * day)).limit(2000).get();
  const n = await deleteRefs([...oldErrors.docs, ...oldRegs.docs, ...oldUsers.docs, ...oldIcs.docs].map((d) => d.ref));
  if (n) logger.info("Gamla felrapporter och sökningar gallrade", { docs: n });
});

// Spola tillbaka (bara administratören): läser ett hushåll som det såg ut vid en viss minut de senaste 7 dagarna
// (Firestores point-in-time recovery) och skriver tillbaka en bil med logg, eller poster som har raderats.
// Bara det valda hushållet rörs. action: "peek" (visa), "car" (återställ en bil), "entries" (återställ raderade poster).
exports.adminRewind = onCall({ timeoutSeconds: 120, memory: "512MiB", maxInstances: 1 }, async (req) => {
  if (req.auth?.uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Bara administratören.");
  const { hid, action, carId } = req.data || {};
  if (typeof hid !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(hid)) throw new HttpsError("invalid-argument", "Fel hushåll.");
  // Hela minuter, mellan 2 minuter och 7 dagar bakåt.
  const at = Math.floor(Number(req.data?.at) / 60000) * 60000;
  if (!(at > Date.now() - 7 * 864e5 + 120000 && at < Date.now() - 120000)) throw new HttpsError("invalid-argument", "Tiden måste vara inom de senaste 7 dagarna.");
  const readTime = admin.firestore.Timestamp.fromMillis(at);
  const H = db.doc(`households/${hid}`);
  const then = await db.runTransaction(async (tx) => {
    const [house, cars, entries, trips] = await Promise.all([tx.get(H), tx.get(H.collection("cars")), tx.get(H.collection("entries")), tx.get(H.collection("trips"))]);
    return { house: house.exists ? house.data() : null, cars: cars.docs, entries: entries.docs, trips: trips.docs };
  }, { readOnly: true, readTime });
  if (!then.house) return { ok: true, house: false, cars: [], missingEntries: 0 };
  const [carsNow, entriesNow] = await Promise.all([H.collection("cars").get(), H.collection("entries").get()]);
  const nowCar = new Map(carsNow.docs.map((d) => [d.id, d.data()]));
  const nowEntry = new Map(entriesNow.docs.map((d) => [d.id, d.data()]));
  // Poster som fanns då men är borta nu, eller ligger i papperskorgen nu.
  const missing = then.entries.filter((e) => !e.data().deletedAt && (!nowEntry.has(e.id) || nowEntry.get(e.id).deletedAt));
  const nameOf = (d) => [d.make, d.model].filter(Boolean).join(" ") || "Bil";

  if (action === "peek") {
    return {
      ok: true, house: true, at,
      cars: then.cars.map((c) => ({
        id: c.id, name: nameOf(c.data()), trashThen: !!c.data().deletedAt,
        now: !nowCar.has(c.id) ? "borta" : nowCar.get(c.id).deletedAt ? "papperskorgen" : "finns",
        entries: then.entries.filter((e) => e.data().carId === c.id && !e.data().deletedAt).length,
      })),
      missingEntries: missing.length,
    };
  }
  // Bilderna läses vid samma tid, så att de kommer med.
  const photosAt = async (ids) => {
    if (!ids.length) return [];
    return db.runTransaction(async (tx) => (await Promise.all(ids.map((id) => tx.get(H.collection("photos").doc(id))))).filter((d) => d.exists), { readOnly: true, readTime });
  };
  const writeAll = async (docs) => {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch();
      docs.slice(i, i + 400).forEach(([ref, data]) => { const d = { ...data }; delete d.deletedAt; delete d.deletedBy; b.set(ref, d); });
      await b.commit();
    }
  };
  if (action === "car") {
    const car = then.cars.find((c) => c.id === carId);
    if (!car) throw new HttpsError("not-found", "Bilen fanns inte då.");
    const ents = then.entries.filter((e) => e.data().carId === carId && !e.data().deletedAt);
    const trs = then.trips.filter((t) => t.data().carId === carId);
    const photoIds = [car.data().photoId, ...ents.flatMap((e) => photoIdsOf(e.data()))].filter(Boolean);
    const photos = await photosAt([...new Set(photoIds)]);
    const docs = [[car.ref, car.data()], ...ents.map((e) => [e.ref, e.data()]), ...trs.map((t) => [t.ref, t.data()]), ...photos.map((p) => [p.ref, p.data()])];
    await writeAll(docs);
    logger.info("Spolat tillbaka bil", { hid, carId, at, docs: docs.length });
    return { ok: true, restored: docs.length, entries: ents.length };
  }
  if (action === "entries") {
    const photos = await photosAt([...new Set(missing.flatMap((e) => photoIdsOf(e.data())))]);
    const docs = [...missing.map((e) => [e.ref, e.data()]), ...photos.map((p) => [p.ref, p.data()])];
    await writeAll(docs);
    logger.info("Spolat tillbaka poster", { hid, at, docs: docs.length });
    return { ok: true, restored: docs.length, entries: missing.length };
  }
  throw new HttpsError("invalid-argument", "Okänd åtgärd.");
});

// Bilens uppgifter från registreringsnumret, via registreringsnummerapi.se (betaltjänst, ca 2 kr per sökning).
// Användarnamnet hos tjänsten är en hemlighet (REGNR_USERNAME) och sätts med:
//   firebase functions:secrets:set REGNR_USERNAME
// Svaret sparas per registreringsnummer i 30 dagar (regcache), så att samma bil inte kostar två gånger.
// Varje hushåll får göra högst REGNR_PER_MONTH nya sökningar i månaden.
const REGNR_USERNAME = defineSecret("REGNR_USERNAME");
const REGNR_PER_MONTH = 10;
const xmlText = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
// Gör om svaret till en platt lista { k, v }. Objekt som { CurrentTextValue: "Volvo" } blir bara "Volvo".
function flattenVehicle(obj, prefix = "", out = []) {
  if (obj == null || out.length > 200) return out;
  if (typeof obj !== "object") { const v = String(obj).trim(); if (v && v !== "null" && prefix) out.push({ k: prefix, v: v.slice(0, 300) }); return out; }
  if (Array.isArray(obj)) {
    if (obj.every((x) => x == null || typeof x !== "object")) { const v = obj.filter((x) => x != null && x !== "").join(", "); if (v) out.push({ k: prefix, v: v.slice(0, 300) }); return out; }
    obj.forEach((x, i) => flattenVehicle(x, `${prefix}[${i}]`, out));
    return out;
  }
  if ("CurrentTextValue" in obj && Object.keys(obj).length <= 3) return flattenVehicle(obj.CurrentTextValue, prefix, out);
  for (const [k, v] of Object.entries(obj)) flattenVehicle(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}
function parseRegResponse(body) {
  const json = body.match(/<vehicleJson>([\s\S]*?)<\/vehicleJson>/i);
  if (json) {
    try { return flattenVehicle(JSON.parse(xmlText(json[1]))); } catch { /* inte JSON, prova XML nedan */ }
  }
  try { return flattenVehicle(JSON.parse(body)); } catch { /* inte ren JSON */ }
  // Annars: alla <Fält>värde</Fält> i XML-svaret.
  const out = [];
  for (const m of body.matchAll(/<([A-Za-z][\w.]*)>([^<]{1,300})<\/\1>/g)) out.push({ k: m[1], v: xmlText(m[2]).trim() });
  return out.filter((x) => x.v);
}
// Spärrar så att krediterna inte tar slut i onödan:
// - samma regnummer: svaret sparas i 30 dagar, "hittades inte" i 7 dagar (kostar inget att fråga igen)
// - samma regnummer samtidigt (dubbeltryck): bara en fråga till tjänsten
// - per person: högst REGNR_PER_DAY sökningar om dagen och en sökning var REGNR_WAIT_S:e sekund (alla sökningar räknas)
// - per hushåll: REGNR_PER_MONTH frågor till tjänsten i månaden
// - totalt för hela appen: REGNR_TOTAL_PER_DAY om dagen, som en nödbroms
// Varje fråga till tjänsten räknas i regstats/{månad}, som administratörssidan visar.
const REGNR_PER_DAY = 5;
const REGNR_WAIT_S = 10;
const REGNR_TOTAL_PER_DAY = 150;
const regInflight = new Map();
exports.hamtaFordon = onCall({ secrets: [REGNR_USERNAME], timeoutSeconds: 30, memory: "256MiB", maxInstances: 3 }, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Logga in först.");
  if (!verifiedUser(req)) throw new HttpsError("permission-denied", "Bekräfta din e-post först.");
  const { hid } = req.data || {};
  const plate = String(req.data?.plate || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{3}[0-9]{2}[A-Z0-9]$/.test(plate) && !/^[A-Z0-9]{2,7}$/.test(plate)) throw new HttpsError("invalid-argument", "Registreringsnumret ser fel ut.");
  if (typeof hid !== "string") throw new HttpsError("invalid-argument", "Hushållet saknas.");
  const house = (await db.doc(`households/${hid}`).get()).data();
  if (!house || !(house.members || []).includes(uid)) throw new HttpsError("permission-denied", "Du hör inte till hushållet.");
  const isAdmin = uid === ADMIN_UID;
  const day = todayStr();
  // Per person: en sökning var tionde sekund och högst fem om dagen. Kontrolleras och räknas i en transaktion,
  // så att flera tryck samtidigt inte kan slinka igenom.
  const userRef = db.doc(`regusers/${uid}`);
  const gate = await db.runTransaction(async (tx) => {
    const u = (await tx.get(userRef)).data() || {};
    const n = u.day === day ? u.n || 0 : 0;
    const wait = Math.ceil((REGNR_WAIT_S * 1000 - (Date.now() - (u.lastAt || 0))) / 1000);
    if (!isAdmin && wait > 0) return { ok: false, reason: "wait", wait };
    if (!isAdmin && n >= REGNR_PER_DAY) return { ok: false, reason: "daily", left: 0 };
    tx.set(userRef, { day, n: n + 1, lastAt: Date.now() });
    return { ok: true, left: REGNR_PER_DAY - n - 1 };
  });
  if (!gate.ok) return gate;
  // Samma bil nyligen: svaret finns redan, och kostar inget.
  const cacheRef = db.doc(`regcache/${plate}`);
  const cached = (await cacheRef.get()).data();
  if (cached?.fields?.length && cached.at > Date.now() - 30 * 864e5) return { ok: true, fields: cached.fields, cached: true, left: gate.left };
  if (cached?.notFound && cached.at > Date.now() - 7 * 864e5) return { ok: false, reason: "notfound", cached: true, left: gate.left };
  // Samma regnummer frågas redan just nu: vänta på det svaret.
  if (regInflight.has(plate)) return regInflight.get(plate);
  const month = day.slice(0, 7);
  const statsRef = db.doc(`regstats/${month}`);
  const usageRef = db.doc(`households/${hid}/ai/${month}`);
  const [usage, stats] = await Promise.all([usageRef.get(), statsRef.get()]);
  if (!isAdmin && (usage.data()?.regnr || 0) >= REGNR_PER_MONTH) return { ok: false, reason: "limit" };
  if ((stats.data()?.days?.[day] || 0) >= REGNR_TOTAL_PER_DAY) { logger.error("Regnummer: dagens tak för hela appen är nått", { day }); return { ok: false, reason: "busy" }; }
  const user = REGNR_USERNAME.value();
  if (!user) { logger.error("REGNR_USERNAME saknas"); return { ok: false, reason: "config" }; }
  const job = (async () => {
    // Räknas innan frågan skickas, så att också misslyckade frågor räknas.
    await Promise.all([
      usageRef.set({ regnr: admin.firestore.FieldValue.increment(1), updatedAt: Date.now() }, { merge: true }),
      statsRef.set({ n: admin.firestore.FieldValue.increment(1), days: { [day]: admin.firestore.FieldValue.increment(1) }, updatedAt: Date.now() }, { merge: true }),
    ]);
    let body, status;
    try {
      const r = await fetch(`https://www.registreringsnummerapi.se/API/reg.asmx/CheckSweden?RegistrationNumber=${encodeURIComponent(plate)}&username=${encodeURIComponent(user)}`, { signal: AbortSignal.timeout(15000) });
      status = r.status;
      body = await r.text();
    } catch (e) {
      logger.warn("Regnummer gick inte att nå", { message: String(e?.message || e).slice(0, 150) });
      return { ok: false, reason: "network" };
    }
    if (status !== 200) {
      const credits = /credit|kredit|saldo|balance|out of/i.test(body);
      logger[credits ? "error" : "info"]("Regnummer svarade med fel", { status, body: body.slice(0, 300) });
      if (credits) { await statsRef.set({ lastError: "Krediterna är slut", lastErrorAt: Date.now() }, { merge: true }); return { ok: false, reason: "credits" }; }
      await cacheRef.set({ notFound: true, at: Date.now() }).catch(() => {});
      return { ok: false, reason: "notfound" };
    }
    const fields = parseRegResponse(body).filter((x) => !/owner|ägare|address|adress|personnummer/i.test(x.k));
    if (fields.length < 2) {
      logger.info("Regnummer utan uppgifter", { body: body.slice(0, 300) });
      await cacheRef.set({ notFound: true, at: Date.now() }).catch(() => {});
      return { ok: false, reason: "notfound" };
    }
    await cacheRef.set({ fields, at: Date.now() }).catch(() => {});
    return { ok: true, fields };
  })();
  const withLeft = job.then((r) => ({ ...r, left: gate.left }));
  regInflight.set(plate, job);
  try { return await withLeft; } finally { regInflight.delete(plate); }
});

// Administratören provlyssnar på Googles svenska röster och väljer Glenns röst och takt.
// action: "list" (rösterna och nuvarande val), "sample" (en provmening med en röst och takt), "set" (spara valet).
exports.adminVoice = onCall({ timeoutSeconds: 30, memory: "256MiB", maxInstances: 1 }, async (req) => {
  if (req.auth?.uid !== ADMIN_UID) throw new HttpsError("permission-denied", "Bara administratören.");
  const { action } = req.data || {};
  const token = await googleToken();
  if (action === "list") {
    const r = await fetch("https://texttospeech.googleapis.com/v1/voices?languageCode=sv-SE", { headers: { Authorization: `Bearer ${token}` } });
    const all = ((await r.json()).voices || []).filter((v) => (v.languageCodes || []).includes("sv-SE"));
    const auto = autoVoice(all);
    const voices = all.map((v) => ({ name: v.name, gender: v.ssmlGender }))
      .sort((a, b) => (a.gender === b.gender ? a.name.localeCompare(b.name) : a.gender === "MALE" ? -1 : 1));
    const cfg = await glennVoiceCfg();
    return { ok: true, voices, current: cfg.voice || auto, autoVoice: auto, auto: !cfg.voice, rate: ttsRate(cfg.rate) };
  }
  const voice = String(req.data?.voice || "");
  if (voice && !/^sv-SE-[A-Za-z0-9-]+$/.test(voice)) throw new HttpsError("invalid-argument", "Fel röst.");
  const rate = ttsRate(Number(req.data?.rate));
  if (action === "sample") {
    const text = spoken("Tjenare! Jag är Glenn. Bilen har gått 214 800 kilometer, och nästa service är om ungefär 15 000 kilometer. Kör försiktigt nu, det är halt ute!");
    const r = await fetch("https://texttospeech.googleapis.com/v1/text:synthesize", {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input: { text }, voice: { languageCode: "sv-SE", name: voice }, audioConfig: { audioEncoding: "MP3", speakingRate: rate } }),
    });
    if (!r.ok) throw new HttpsError("unavailable", `Rösten gick inte att prova (${r.status}).`);
    return { ok: true, audio: (await r.json()).audioContent };
  }
  if (action === "set") {
    await db.doc("config/glenn").set({ voice: voice || null, rate, updatedAt: Date.now() }, { merge: true });
    voiceCfg = null; ttsVoice = null;
    return { ok: true };
  }
  throw new HttpsError("invalid-argument", "Okänd åtgärd.");
});


/* ------------------------------------------------------------------------------------------------
   Live Activity för automatiska resor. iOS tillåter bara att appen själv startar rutan på låsskärmen
   när appen är öppen. En automatisk resa börjar i bakgrunden, så telefonen ber servern om hjälp:
   servern skickar en "push-to-start" via Apple (iOS 17.2 och senare), som startar rutan direkt.
   Telefonen sparar sin startnyckel hos Apple i liveDevices/{nyckel} (se appen), och anropar liveStart
   med sin egen slumpade nyckel när resan börjar.
   Hemligheter: APNS_KEY (innehållet i .p8-filen för notiser), APNS_KEY_ID och APNS_TEAM_ID.
------------------------------------------------------------------------------------------------ */
const http2 = require("http2");
const nodeCrypto = require("crypto");
const APNS_KEY = defineSecret("APNS_KEY");
const APNS_KEY_ID = defineSecret("APNS_KEY_ID");
const APNS_TEAM_ID = defineSecret("APNS_TEAM_ID");
const APNS_TOPIC = "se.bildagboken.app.push-type.liveactivity";
let apnsJwt = null;
function apnsToken() {
  // Apple vill ha en ny nyckel högst en gång per 20 minuter och godtar den i en timme.
  if (apnsJwt && Date.now() - apnsJwt.at < 40 * 60e3) return apnsJwt.token;
  const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
  const head = b64({ alg: "ES256", kid: APNS_KEY_ID.value().trim() });
  const body = b64({ iss: APNS_TEAM_ID.value().trim(), iat: Math.floor(Date.now() / 1000) });
  const sig = nodeCrypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: APNS_KEY.value(), dsaEncoding: "ieee-p1363" }).toString("base64url");
  apnsJwt = { token: `${head}.${body}.${sig}`, at: Date.now() };
  return apnsJwt.token;
}
function apnsSend(deviceToken, payload) {
  return new Promise((resolve) => {
    const client = http2.connect("https://api.push.apple.com");
    client.on("error", (e) => resolve({ status: 0, body: String(e.message || e) }));
    const req = client.request({
      ":method": "POST", ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${apnsToken()}`, "apns-topic": APNS_TOPIC, "apns-push-type": "liveactivity",
      "apns-priority": "10", "content-type": "application/json",
    });
    let status = 0, body = "";
    req.on("response", (h) => { status = h[":status"]; });
    req.on("data", (c) => { body += c; });
    req.on("end", () => { client.close(); resolve({ status, body }); });
    req.on("error", (e) => { client.close(); resolve({ status: 0, body: String(e.message || e) }); });
    req.setTimeout(10000, () => { req.close(); });
    req.end(JSON.stringify(payload));
  });
}
exports.liveStart = onRequest({ secrets: [APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID], invoker: "public", timeoutSeconds: 20, memory: "256MiB", maxInstances: 2 }, async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ ok: false });
  const { key, car } = req.body || {};
  if (typeof key !== "string" || !/^[a-f0-9]{32}$/.test(key)) return res.status(400).json({ ok: false });
  const ref = db.doc(`liveDevices/${key}`);
  const snap = await ref.get();
  const d = snap.exists ? snap.data() : null;
  if (!d?.token) return res.status(404).json({ ok: false, reason: "no-token" });
  // Högst en start i minuten per telefon.
  if (d.lastStart && Date.now() - d.lastStart < 60e3) return res.json({ ok: true, skipped: true });
  await ref.update({ lastStart: Date.now() });
  const en = d.lang === "en";
  const now = Date.now() / 1000;
  // ActivityKit läser datum som sekunder sedan 2001-01-01.
  const payload = {
    aps: {
      timestamp: Math.floor(now), event: "start",
      "content-state": { from: "", to: "", kind: "", km: 0, paused: false, elapsed: 0 },
      "attributes-type": "TripActivityAttributes",
      attributes: { tripId: "auto", start: now - 978307200, car: String(car || "").slice(0, 60), lang: en ? "en" : "sv" },
      alert: { title: en ? "Trip started" : "Körning startad", body: en ? "Bildagboken is measuring the trip." : "Bildagboken mäter resan." },
    },
  };
  const r = await apnsSend(d.token, payload);
  if (r.status !== 200) logger.warn("liveStart", r.status, r.body);
  // Ogiltig nyckel hos Apple: ta bort den, telefonen skickar en ny.
  if (r.status === 410 || /BadDeviceToken|Unregistered/.test(r.body)) await ref.update({ token: admin.firestore.FieldValue.delete() }).catch(() => {});
  res.json({ ok: r.status === 200, status: r.status });
});
