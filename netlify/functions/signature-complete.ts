import { Handler } from '@netlify/functions'
import { createClient } from '@supabase/supabase-js'
import { controllaDispositivo } from './utils/dispositivo'
import { leggiFirmaConfig } from './utils/firmaConfig'
import { otpVerificatoAncoraValido, OTP_VERIFICATO_VALIDO_MINUTI } from './utils/verificaOtp'
import { percorsoStorage } from '../../src/utils/nomeFileSicuro'
import crypto from 'crypto'
import { PDFDocument, rgb, StandardFonts, pushGraphicsState, popGraphicsState, concatTransformationMatrix } from 'pdf-lib'
import QRCode from 'qrcode'
import { richiestaChiusa, rispostaRichiestaChiusa, STATI_APERTI } from './utils/richiestaChiusa'
// DR7 Supabase — primary (signature_requests, contracts, bookings, customers_extended)
const supabase = createClient(
    process.env.DR7_SUPABASE_URL || 'https://ahpmzjgkfxrrgxyirasa.supabase.co',
    process.env.DR7_SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// DR7 Trust Supabase — secondary (copy signed docs + marketing consent)
const supabaseTrustera = createClient(
    process.env.SUPABASE_URL || 'https://zkcvsewfqnukdkvcairk.supabase.co',
    process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// Ogni firma non riuscita lascia una riga nell'audit trail, con il motivo:
// lo staff la vede nella scheda della richiesta. Non deve mai far fallire nulla.
async function registraErroreFirma(richiestaId: string, descrizione: string, ip: string, ua: string) {
    try {
        await supabase.from('signature_audit_trail').insert({
            signature_request_id: richiestaId,
            event_type: 'errore_firma',
            event_description: descrizione.slice(0, 1000),
            ip_address: ip,
            user_agent: ua,
            metadata: { fonte: 'signature-complete' },
        })
    } catch (e: any) {
        console.error('[signature-complete] audit errore_firma non scritto:', e?.message)
    }
}

/** Posto di una firma: pagina da 1, angolo in basso a sinistra in punti, scala (1 = 130 x 42 pt). */
type PostoFirma = { p: number; x: number; y: number; s: number }

/** I posti firma che DR7 scrive nel contratto (parole chiave del PDF), per ruolo. */
function leggiPostiFirma(pdfDoc: PDFDocument): Record<string, PostoFirma[]> | null {
    const ETICHETTA = 'dr7-firme='
    try {
        const k = pdfDoc.getKeywords() || ''
        const i = k.indexOf(ETICHETTA)
        if (i < 0) return null
        const grezzi = JSON.parse(k.slice(i + ETICHETTA.length)) as Record<string, PostoFirma[]>
        const ok = (q: PostoFirma) => Number.isInteger(q?.p) && [q.x, q.y, q.s].every(Number.isFinite) && q.s >= 0.3 && q.s <= 3
        return Object.fromEntries(Object.entries(grezzi).map(([ruolo, v]) => [ruolo, (Array.isArray(v) ? v : []).filter(ok)]))
    } catch (e) {
        console.warn('[signature-complete] posti firma non letti dal PDF:', e)
        return null
    }
}

export const handler: Handler = async (event) => {
    if (event.httpMethod !== 'POST') {
        return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) }
    }

    let richiestaId: string | null = null
    let ipRichiesta = 'unknown'
    let uaRichiesta = 'unknown'
    try {
        const { token, signatureImage, signatureImage2, marketingConsent, confermaFirma, deviceId } = JSON.parse(event.body || '{}')

        if (!token) {
            return { statusCode: 400, body: JSON.stringify({ error: 'Token richiesto' }) }
        }

        const ipAddress = event.headers['x-forwarded-for'] || event.headers['client-ip'] || 'unknown'
        const userAgent = event.headers['user-agent'] || 'unknown'

        // Fetch signature request
        const { data: sigRequest, error } = await supabase
            .from('signature_requests')
            .select('*')
            .eq('token', token)
            .single()

        if (error || !sigRequest) {
            return { statusCode: 404, body: JSON.stringify({ error: 'Richiesta di firma non trovata' }) }
        }
        richiestaId = sigRequest.id
        ipRichiesta = ipAddress
        uaRichiesta = userAgent

        // Link sostituito da un rinvio, annullato o scaduto: mai riaprirlo (utils/richiestaChiusa.ts).
        if (richiestaChiusa(sigRequest.status)) return rispostaRichiestaChiusa(sigRequest.status)

        // Link personale: solo il primo dispositivo che l'ha aperto (utils/dispositivo.ts).
        const bloccoDispositivo = await controllaDispositivo(supabase, sigRequest, deviceId, event)
        if (bloccoDispositivo) return bloccoDispositivo

        // Validate state
        if (sigRequest.status === 'signed') {
            return { statusCode: 400, body: JSON.stringify({ error: 'Il documento e gia stato firmato' }) }
        }

        // Con l'OTP acceso (Centralina Pro > Firma del contratto) si firma solo
        // dopo il codice. Con l'OTP spento la firma e' il pulsante "Firma il
        // Contratto": lo decide il server rileggendo la config, non la pagina,
        // cosi' nessuno salta il codice quando e' richiesto.
        let firmaConPulsante = false
        // 01/10/2026: un codice verificato vale OTP_VERIFICATO_VALIDO_MINUTI
        // (utils/verificaOtp.ts). Oltre, o senza otp_verified_at, si chiede un
        // codice nuovo: signature-send-otp lo rimanda per queste righe.
        if (sigRequest.status === 'otp_verified' && !otpVerificatoAncoraValido(sigRequest)) {
            return { statusCode: 401, body: JSON.stringify({ error: `Il codice di verifica e' scaduto (valido ${OTP_VERIFICATO_VALIDO_MINUTI} minuti). Richiedi un nuovo codice per firmare.`, code: 'otp_scaduto' }) }
        }
        if (sigRequest.status !== 'otp_verified') {
            const firma = await leggiFirmaConfig(supabase, sigRequest)
            const statoFirmabile = sigRequest.status === 'pending' || sigRequest.status === 'otp_sent'
            if (firma.otpAttivo || confermaFirma !== true || !statoFirmabile) {
                return { statusCode: 400, body: JSON.stringify({ error: 'Verifica OTP richiesta prima della firma' }) }
            }
            firmaConPulsante = true
        }

        // 25/09/2026 — Posizione obbligatoria (Centralina Pro): serve una
        // posizione acquisita dalla pagina nella fase "firma" (signature-posizione),
        // al massimo 10 minuti fa. Mai quella dell'apertura al posto di questa.
        const configFirma = await leggiFirmaConfig(supabase, sigRequest)
        if (configFirma.gpsObbligatorio) {
            const { data: ultimaPosizione } = await supabase
                .from('signature_audit_trail')
                .select('event_type, metadata, created_at')
                .eq('signature_request_id', sigRequest.id)
                .in('event_type', ['gps_captured', 'gps_permission_denied', 'gps_unavailable'])
                .gte('created_at', new Date(Date.now() - 10 * 60 * 1000).toISOString())
                .order('created_at', { ascending: false })
                .limit(10)
            const posizioneFirma = (ultimaPosizione || []).find((r: any) => r.metadata?.fase === 'firma') || null
            if (posizioneFirma?.event_type !== 'gps_captured') {
                await supabase.from('signature_audit_trail').insert({
                    signature_request_id: sigRequest.id,
                    event_type: 'security_block',
                    event_description: "Firma non consentita: la posizione del dispositivo e' obbligatoria (Centralina Pro) e non e' stata autorizzata",
                    ip_address: ipAddress,
                    user_agent: userAgent,
                    metadata: { motivo: 'gps_obbligatorio' },
                })
                return { statusCode: 400, body: JSON.stringify({ error: "Per firmare questo documento e' necessario autorizzare la posizione del dispositivo.", code: 'gps_richiesto' }) }
            }
        }

        if (new Date(sigRequest.token_expires_at) < new Date()) {
            await supabase
                .from('signature_requests')
                .update({ status: 'expired', updated_at: new Date().toISOString() })
                .eq('id', sigRequest.id)
            return { statusCode: 410, body: JSON.stringify({ error: 'Il link di firma e scaduto' }) }
        }

        if (firmaConPulsante) {
            await supabase.from('signature_audit_trail').insert({
                signature_request_id: sigRequest.id,
                event_type: 'firma_confermata',
                event_description: `Firma confermata con il pulsante "Firma il Contratto" da ${sigRequest.signer_name || sigRequest.signer_email} (OTP non richiesto)`,
                ip_address: ipAddress,
                user_agent: userAgent,
                metadata: { metodo: 'pulsante', confermata_at: new Date().toISOString() }
            })
            await supabase
                .from('signature_requests')
                .update({ signer_ip: ipAddress, signer_user_agent: userAgent, updated_at: new Date().toISOString() })
                .eq('id', sigRequest.id)
        }

        // Look up which channel was used for OTP (WhatsApp or email) from audit trail
        let otpChannel: 'whatsapp' | 'email' = 'email'
        const { data: otpAudit } = await supabase
            .from('signature_audit_trail')
            .select('metadata')
            .eq('signature_request_id', sigRequest.id)
            .eq('event_type', 'otp_sent')
            .order('created_at', { ascending: false })
            .limit(1)
        if (otpAudit && otpAudit.length > 0 && otpAudit[0].metadata?.channel) {
            otpChannel = otpAudit[0].metadata.channel
        }

        // Fetch original document — either from contract or standalone document
        let contract: any = null
        let originalPdfUrl: string | null = null
        let docIdentifier: string = sigRequest.id

        if (sigRequest.contract_id) {
            const { data: contractData } = await supabase
                .from('contracts')
                .select('*')
                .eq('id', sigRequest.contract_id)
                .single()
            contract = contractData
            originalPdfUrl = contract?.pdf_url
            docIdentifier = contract?.contract_number || sigRequest.contract_id
        } else {
            // Standalone document
            originalPdfUrl = sigRequest.document_url
            docIdentifier = sigRequest.document_name || 'documento'
        }

        if (!originalPdfUrl) {
            return { statusCode: 404, body: JSON.stringify({ error: 'Documento PDF non trovato' }) }
        }

        // Download the original (CURRENT) contract PDF and compute its hash FIRST.
        // Serve sia per il controllo integrità sia per decidere se l'eventuale
        // firma accumulata di un altro firmatario è sulla STESSA versione corrente.
        const origPdfResponse = await fetch(originalPdfUrl)
        if (!origPdfResponse.ok) {
            return { statusCode: 500, body: JSON.stringify({ error: 'Impossibile scaricare il PDF' }) }
        }
        const originalPdfBytes = new Uint8Array(await origPdfResponse.arrayBuffer())
        const currentHash = crypto.createHash('sha256').update(Buffer.from(originalPdfBytes)).digest('hex')

        // Verify PDF integrity (hash must match what was stored at init)
        if (sigRequest.original_pdf_hash && currentHash !== sigRequest.original_pdf_hash) {
            await supabase.from('signature_audit_trail').insert({
                signature_request_id: sigRequest.id,
                event_type: 'integrity_check_failed',
                event_description: 'Hash del PDF non corrisponde. Il documento potrebbe essere stato modificato.',
                ip_address: ipAddress,
                user_agent: userAgent,
                metadata: { expected_hash: sigRequest.original_pdf_hash, actual_hash: currentHash }
            })
            return {
                statusCode: 409,
                body: JSON.stringify({ error: 'Il documento e stato modificato dopo la creazione della richiesta di firma. Genera una nuova richiesta.' })
            }
        }

        // ── Accumulative signing: usa l'ultimo PDF firmato come base SOLO se quel
        // firmatario ha firmato la STESSA versione corrente del contratto (stesso
        // original_pdf_hash). BUG 2026-06: dopo "modifica + rigenera contratto"
        // restava una firma vecchia su una versione OBSOLETA; accumulando su
        // quella, il PDF firmato finale mostrava i DATI VECCHI. Filtrando per
        // original_pdf_hash === currentHash si riparte sempre dalla versione
        // corrente quando il contratto è stato rigenerato. ──
        // 14/10/2026 — Documento libero inviato a PIU' firmatari dalla tab DR7
        // Trust: stesso gruppo_firma = UN documento. Prima ogni firmatario
        // firmava una copia sua e la copia "firmata" partiva al primo che
        // firmava, con la sola sua firma. Ora si accumula come sui contratti.
        const gruppoFirma: string | null = !sigRequest.contract_id ? (sigRequest.gruppo_firma || null) : null
        const chiaveDocumento: [string, string] | null = sigRequest.contract_id
            ? ['contract_id', sigRequest.contract_id]
            : gruppoFirma ? ['gruppo_firma', gruppoFirma] : null

        let basePdfUrl = originalPdfUrl
        let isFirstSigner = true
        if (chiaveDocumento) {
            const { data: signedRequests } = await supabase
                .from('signature_requests')
                .select('id, signed_pdf_url, signed_at, original_pdf_hash')
                .eq(chiaveDocumento[0], chiaveDocumento[1])
                .eq('status', 'signed')
                .eq('original_pdf_hash', currentHash)
                .neq('id', sigRequest.id)
                .order('signed_at', { ascending: false })
                .limit(1)

            if (signedRequests && signedRequests.length > 0 && signedRequests[0].signed_pdf_url) {
                basePdfUrl = signedRequests[0].signed_pdf_url
                isFirstSigner = false
                console.log(`[signature-complete] Using accumulated PDF from previous signer (same version) as base`)
            }
        }

        // Download the base PDF (accumulated or original) for modification
        let basePdfBytes: Uint8Array
        if (basePdfUrl === originalPdfUrl) {
            basePdfBytes = originalPdfBytes
        } else {
            const basePdfResponse = await fetch(basePdfUrl)
            if (!basePdfResponse.ok) {
                console.warn('[signature-complete] Could not download accumulated PDF, falling back to original')
                basePdfBytes = originalPdfBytes
                isFirstSigner = true
            } else {
                basePdfBytes = new Uint8Array(await basePdfResponse.arrayBuffer())
            }
        }

        // Load and modify PDF — add seals
        const pdfDoc = await PDFDocument.load(basePdfBytes)
        const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
        const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)


        const signedAt = new Date()
        const signedAtRome = signedAt.toLocaleString('it-IT', { timeZone: 'Europe/Rome' })

        // ── Determine signer position (needed for seal placement + footer offset) ──
        let signerIndex = 0
        // 2026-05-29: signerRole — quando un booking DR7 ha fideiussori
        // solidali (booking_details.guarantors[]), il signer corrente puo'
        // essere fideiussore_1/2/3 invece di customer / 2° guidatore.
        // Posizioniamo il seal sotto nel riquadro "Firma del garante" in
        // colonne (1=sx, 2=centro, 3=dx) invece di farlo cadere nel box
        // "2° guidatore" del template.
        let signerRole: 'locatore' | '1_guidatore' | '2_guidatore' | 'fideiussore_1' | 'fideiussore_2' | 'fideiussore_3' | 'garante' = '1_guidatore'
        // Contratto intestato a societa' / PA: la firma dell'azienda va nel
        // riquadro in basso "Firma del garante o Firma, timbro aziendale",
        // accanto a quella del garante — non nel box "1° guidatore".
        let contrattoAziendale = false
        if (gruppoFirma) {
            const { data: richiesteGruppo } = await supabase
                .from('signature_requests')
                .select('id, created_at')
                .eq('gruppo_firma', gruppoFirma)
                .in('status', ['signed', 'otp_verified', 'otp_sent', 'pending'])
                .order('created_at', { ascending: true })
            signerIndex = Math.max((richiesteGruppo || []).findIndex((r: any) => r.id === sigRequest.id), 0)
            console.log(`[signature-complete] Documento con piu' firmatari: indice ${signerIndex} di ${richiesteGruppo?.length || 1}`)
        }
        if (sigRequest.contract_id) {
            const { data: allRequests } = await supabase
                .from('signature_requests')
                .select('id, created_at, signer_name, signer_email, signer_phone')
                .eq('contract_id', sigRequest.contract_id)
                .in('status', ['signed', 'otp_verified', 'otp_sent', 'pending'])
                .order('created_at', { ascending: true })
            if (allRequests) {
                signerIndex = allRequests.findIndex((r: any) => r.id === sigRequest.id)
                if (signerIndex < 0) signerIndex = 0
            }
            console.log(`[signature-complete] Signer index: ${signerIndex} of ${allRequests?.length || 1}`)

            // ── Role detection via booking_details ────────────────────
            // 2026-05-29: ORDER IS CRITICAL. Controlliamo PRIMA i fideiussori
            // (match by NAME, che e' unico) e SOLO DOPO il customer / 2° guidatore.
            // Motivo: i fideiussori senza email in OperatoriTab ricevono in
            // fallback l'email del CUSTOMER quando salvati in signature_requests.
            // Quindi confrontare per email metterebbe TUTTI i fideiussori senza
            // email nel ruolo di customer. Il match by name evita la collisione.
            try {
                const { data: ctx } = await supabase
                    .from('contracts')
                    .select('booking_id')
                    .eq('id', sigRequest.contract_id)
                    .maybeSingle()
                if (ctx?.booking_id) {
                    const { data: bk } = await supabase
                        .from('bookings')
                        .select('customer_email, customer_phone, customer_name, booking_details')
                        .eq('id', ctx.booking_id)
                        .maybeSingle()
                    const normPhone = (s: any) => String(s || '').replace(/[\s\+\-\(\)]/g, '').replace(/^00/, '').toLowerCase()
                    const normEmail = (s: any) => String(s || '').trim().toLowerCase()
                    const normName = (s: any) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')
                    const sigEmail = normEmail(sigRequest.signer_email)
                    const sigPhone = normPhone(sigRequest.signer_phone)
                    const sigName = normName(sigRequest.signer_name)

                    // Step 1: fideiussori PRIMA (by name OR phone; mai by email
                    // perche' potrebbero condividere l'email fallback del customer)
                    const fids: any[] = Array.isArray(bk?.booking_details?.guarantors)
                        ? bk.booking_details.guarantors
                        : []
                    // 17/09/2026 — CONTRATTO AZIENDALE. Il garante e' quasi
                    // sempre il legale rappresentante della societa' che
                    // noleggia: stesso telefono dell'azienda. Col fallback sul
                    // telefono anche l'AZIENDA finiva classificata fideiussore,
                    // e i due sigilli venivano stampati nello stesso riquadro,
                    // uno sopra l'altro: il box "1° guidatore" restava vuoto e
                    // sul contratto si vedeva una firma sola. Il telefono non
                    // basta a dire chi e' chi quando e' lo stesso numero:
                    // se il nome e' quello dell'intestatario, e' l'intestatario.
                    const nomeCliente = normName(bk?.customer_name)
                    const nomeClienteScheda = normName(bk?.booking_details?.customer?.fullName)
                    const firmatarioEIntestatario = !!sigName
                        && ((nomeCliente && sigName === nomeCliente) || (nomeClienteScheda && sigName === nomeClienteScheda))

                    const clienteId = bk?.booking_details?.customer?.customerId || bk?.booking_details?.customer?.id
                    if (clienteId) {
                        const { data: cli } = await supabase
                            .from('customers_extended')
                            .select('tipo_cliente')
                            .eq('id', clienteId)
                            .maybeSingle()
                        contrattoAziendale = cli?.tipo_cliente === 'azienda' || cli?.tipo_cliente === 'pubblica_amministrazione'
                    }

                    let matchedFid: 1 | 2 | 3 | null = null
                    for (const row of fids) {
                        const n = Number(row?.index)
                        if (n !== 1 && n !== 2 && n !== 3) continue
                        const fName = normName(row[`garante_${n}_nome_cognome`])
                        const fPhone = normPhone(row[`garante_${n}_telefono`])
                        // Name match e' la chiave primaria (unica per riga)
                        if (sigName && fName && sigName === fName) {
                            matchedFid = n as 1 | 2 | 3
                            break
                        }
                        // Phone fallback se il name e' vuoto/typo — ma mai per
                        // l'intestatario del contratto.
                        if (!firmatarioEIntestatario && sigPhone && fPhone && sigPhone === fPhone) {
                            matchedFid = n as 1 | 2 | 3
                            break
                        }
                    }
                    if (matchedFid) {
                        signerRole = `fideiussore_${matchedFid}` as typeof signerRole
                    } else {
                        // Step 2: 2° guidatore (by phone preferibilmente, by name come fallback)
                        const sd = bk?.booking_details?.second_driver
                        const sdName = normName((sd?.name || '') + ' ' + (sd?.surname || ''))
                        const sdEmail = normEmail(sd?.email)
                        const sdPhone = normPhone(sd?.phone)
                        if (!firmatarioEIntestatario
                            && ((sigPhone && sdPhone && sigPhone === sdPhone)
                                || (sigName && sdName && sigName === sdName)
                                || (sigEmail && sdEmail && sigEmail === sdEmail))) {
                            signerRole = '2_guidatore'
                        } else {
                            // Step 3: garante veicolo (cauzione_auto legacy)
                            const gv = bk?.booking_details?.garante_veicolo
                            const gvName = normName((gv?.nome || '') + ' ' + (gv?.cognome || ''))
                            const gvEmail = normEmail(gv?.email)
                            const gvPhone = normPhone(gv?.telefono || gv?.phone)
                            if (!firmatarioEIntestatario
                                && ((sigPhone && gvPhone && sigPhone === gvPhone)
                                    || (sigName && gvName && sigName === gvName)
                                    || (sigEmail && gvEmail && sigEmail === gvEmail))) {
                                signerRole = 'garante'
                            } else {
                                // Step 4: default -> customer (1° guidatore)
                                signerRole = '1_guidatore'
                            }
                        }
                    }
                    console.log(`[signature-complete] Role detected: ${signerRole} for "${sigRequest.signer_name}" (email=${sigEmail}, phone=${sigPhone})`)
                }
            } catch (roleErr: any) {
                console.warn('[signature-complete] Role detection failed (fallback to index-based):', roleErr?.message)
            }
        }

        // ── DR7 Trust Verified Seals with QR code on last page ──
        // FIRMA LOCATORE gets a seal too (Ilenia Campagnola), same format as guidatore
        {
            const verifyUrl = `https://dr7trust.com/verify/${currentHash}`
            const qrPng = await QRCode.toBuffer(verifyUrl, { type: 'png', width: 300, margin: 1 })
            const qrImage = await pdfDoc.embedPng(qrPng)

            // Embed DR7 Trust logo
            let logoImage: any = null
            try {
                const logoResp = await fetch('https://dr7trust.com/dr7trust-logo.png')
                if (logoResp.ok) {
                    logoImage = await pdfDoc.embedPng(new Uint8Array(await logoResp.arrayBuffer()))
                }
            } catch (e) {
                console.warn('[signature-complete] Could not embed logo:', e)
            }

            const pages = pdfDoc.getPages()
            const sealPage = pages[pages.length - 1]
            const { width: pageWidth } = sealPage.getSize()

            const certId = `TR-${new Date().getFullYear()}-${currentHash.slice(0, 8).toUpperCase()}`

            // 15/12/2026 — Contratto DR7 modello 2026: i riquadri delle firme non
            // sono piu' sull'ultima pagina. Chi genera il PDF li scrive nelle
            // parole chiave del documento (ruolo -> pagine e coordinate pdf-lib);
            // senza quella riga si firma come prima, sull'ultima pagina.
            const postiContratto = contract ? leggiPostiFirma(pdfDoc) : null
            const postiDi = (ruolo: string) => (postiContratto?.[ruolo] || [])
                .filter(q => pages[q.p - 1])
                .map(q => ({ pg: pages[q.p - 1], sx: q.x, sy: q.y, scala: q.s }))

            // Seal dimensions — compact to fit inside contract signature boxes
            const sealW = 130
            const sealH = 42

            const darkGreen = rgb(0.06, 0.35, 0.18)
            const sealGray = rgb(0.35, 0.35, 0.35)
            const sealLightGray = rgb(0.75, 0.75, 0.75)

            // Contract last page layout (A4 = 595pt, y=0 at bottom):
            //   Row 1 (y≈105–235): FIRMA LOCATORE (x 30–208) | 1° guidatore (x 208–388) | 2° guidatore (x 388–567)
            //   Row 2 (y≈30–105):  Firma del garante (full width x 30–567)
            // From screenshot: three-column row bottom border ≈ y=105, top ≈ y=235

            // ── FIRMA LOCATORE seal (only drawn by the first signer to complete) ──
            if (contract && isFirstSigner) {
                // Senza posti nel PDF: colonna LOCATORE dell'ultima pagina.
                const postiLocatore = postiDi('locatore')
                if (!postiLocatore.length) postiLocatore.push({ pg: sealPage, sx: 40, sy: 135, scala: 1 })
                for (const { pg, sx: locSealX, sy: locSealY, scala } of postiLocatore) {
                if (scala !== 1) pg.pushOperators(pushGraphicsState(), concatTransformationMatrix(scala, 0, 0, scala, locSealX * (1 - scala), locSealY * (1 - scala)))

                // Draw seal for Ilenia Campagnola
                pg.drawRectangle({
                    x: locSealX, y: locSealY, width: sealW, height: sealH,
                    borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.75,
                    color: rgb(1, 1, 1),
                })
                const locHeaderY = locSealY + sealH - 12
                if (logoImage) {
                    const hLogoH = 9
                    const hLogoW = (logoImage.width / logoImage.height) * hLogoH
                    pg.drawImage(logoImage, { x: locSealX + 4, y: locHeaderY - 1, width: hLogoW, height: hLogoH })
                    pg.drawText('Verified Seal', { x: locSealX + 4 + hLogoW + 2, y: locHeaderY + 1, size: 4.5, font, color: sealLightGray })
                } else {
                    pg.drawText('DR7 Trust  Verified Seal', { x: locSealX + 4, y: locHeaderY + 1, size: 4.5, font: fontBold, color: sealGray })
                }
                const locInfoX = locSealX + 4
                const locInfoY = locHeaderY - 9
                pg.drawText('Ilenia Campagnola', { x: locInfoX, y: locInfoY, size: 5.5, font: fontBold, color: rgb(0.1, 0.1, 0.1) })
                const dd = String(signedAt.getDate()).padStart(2, '0')
                const mo = String(signedAt.getMonth() + 1).padStart(2, '0')
                const yy = signedAt.getFullYear()
                const hh = String(signedAt.getHours()).padStart(2, '0')
                const mi = String(signedAt.getMinutes()).padStart(2, '0')
                pg.drawText(`${dd}/${mo}/${yy} — ${hh}:${mi} CET`, { x: locInfoX, y: locInfoY - 7, size: 4, font, color: sealGray })
                pg.drawText(`ID: ${certId}`, { x: locInfoX, y: locInfoY - 13, size: 3.5, font, color: sealLightGray })
                const locQrSize = 13
                pg.drawImage(qrImage, { x: locSealX + sealW - locQrSize - 4, y: locInfoY - 3, width: locQrSize, height: locQrSize })
                const locFooterY = locSealY
                pg.drawText('Verifica ', { x: locSealX + 4, y: locFooterY + 2, size: 3, font, color: sealLightGray })
                pg.drawText('AuditTrail', { x: locSealX + 4 + font.widthOfTextAtSize('Verifica ', 3), y: locFooterY + 2, size: 3, font: fontBold, color: darkGreen })
                if (logoImage) {
                    const lH = 6
                    const lW = (logoImage.width / logoImage.height) * lH
                    pg.drawImage(logoImage, { x: locSealX + sealW - lW - 4, y: locFooterY + 1, width: lW, height: lH })
                }
                if (scala !== 1) pg.pushOperators(popGraphicsState())
                }
                console.log('[signature-complete] FIRMA LOCATORE seal placed')
            }

            // ── Guidatore / Garante / Fideiussore seal positions ──
            // Layout PDF master DR7:
            //   Row 1 top (y≈105–235): LOCATORE (col 30–248, seal x=40) |
            //                          1° guidatore (col 248–438, seal x=230) |
            //                          2° guidatore (col 438–567, seal x=437)
            //   Row 2 bottom (y≈30–105): "Firma del garante o Firma, timbro aziendale"
            //                            in 3 colonne EQUIVALENTI alla riga top
            //                            (direzione redesigna il PDF in modo
            //                            speculare): fideiussore_1 → col sx,
            //                            fideiussore_2 → col centro, fideiussore_3
            //                            → col dx. Stesse X cosi' i seal sono
            //                            allineati verticalmente top↔bottom.
            // 2026-05-29: usiamo signerRole (non signerIndex) per evitare che
            // un fideiussore cada nel box "2° guidatore" quando il booking
            // non ha secondo guidatore reale.
            let sealX: number
            let sealYPos: number
            // 17/09/2026 — CONTRATTO AZIENDALE: azienda e garanti affiancati
            // nel riquadro in basso, da sinistra: azienda | garante 1 |
            // garante 2 | garante 3 (passo 132 = sigillo 130 + 2 di aria,
            // l'ultimo finisce a x=562, dentro il bordo a 567).
            const colonnaBassoAziendale = (i: number) => 36 + i * 132
            if (contrattoAziendale && signerRole === '1_guidatore') {
                sealX = colonnaBassoAziendale(0)
                sealYPos = 35
            } else if (contrattoAziendale && (signerRole === 'fideiussore_1' || signerRole === 'garante')) {
                sealX = colonnaBassoAziendale(1)
                sealYPos = 35
            } else if (contrattoAziendale && signerRole === 'fideiussore_2') {
                sealX = colonnaBassoAziendale(2)
                sealYPos = 35
            } else if (contrattoAziendale && signerRole === 'fideiussore_3') {
                sealX = colonnaBassoAziendale(3)
                sealYPos = 35
            } else if (signerRole === '1_guidatore') {
                sealX = 230
                sealYPos = 135
            } else if (signerRole === '2_guidatore') {
                sealX = 437
                sealYPos = 135
            } else if (signerRole === 'fideiussore_1') {
                sealX = 40            // colonna sinistra (allineata a LOCATORE top)
                sealYPos = 35
            } else if (signerRole === 'fideiussore_2') {
                sealX = 230           // colonna centro (allineata a 1° guidatore top)
                sealYPos = 35
            } else if (signerRole === 'fideiussore_3') {
                sealX = 437           // colonna destra (allineata a 2° guidatore top)
                sealYPos = 35
            } else {
                // 'garante' (cauzione_auto, single legacy garante) o unknown
                // -> centro della riga (compatibilita' indietro).
                sealX = (pageWidth - sealW) / 2
                sealYPos = 35
            }

            // 14/10/2026 — Documento libero con posizioni scelte dallo staff
            // (tab DR7 Trust > Posiziona firma, colonna posizione_firma): una o
            // piu' {pagina 1-based, x, y} = angolo in alto a sinistra del
            // sigillo in frazione della pagina, origine in alto a sinistra. Si
            // convertono nelle coordinate pdf-lib (origine in basso a sinistra)
            // sul riquadro visibile della pagina. I contratti DR7 restano
            // automatici; un solo oggetto (prima versione) vale come elenco di uno.
            const scelte: any[] = Array.isArray(sigRequest.posizione_firma)
                ? sigRequest.posizione_firma
                : sigRequest.posizione_firma ? [sigRequest.posizione_firma] : []
            // 15/10/2026: `scala` = grandezza del sigillo scelta dallo staff
            // (1 = 130 x 42 pt, da 0,5 a 3); assente = 1.
            const posti: { pg: typeof sealPage; sx: number; sy: number; scala: number }[] = []
            if (!sigRequest.contract_id) {
                for (const posizione of scelte) {
                    if (!posizione || !Number.isInteger(Number(posizione.pagina))) continue
                    const pagina = pages[Math.min(Math.max(Number(posizione.pagina), 1), pages.length) - 1]
                    const box = pagina.getCropBox()
                    const fx = Math.min(Math.max(Number(posizione.x) || 0, 0), 1)
                    const fy = Math.min(Math.max(Number(posizione.y) || 0, 0), 1)
                    const scala = Math.min(Math.max(Number(posizione.scala) || 1, 0.5), 3)
                    const w = sealW * scala
                    const h = sealH * scala
                    posti.push({
                        pg: pagina,
                        sx: Math.min(Math.max(box.x + fx * box.width, box.x), box.x + box.width - w),
                        sy: Math.min(Math.max(box.y + box.height - fy * box.height - h, box.y), box.y + box.height - h),
                        scala,
                    })
                }
                if (posti.length) console.log(`[signature-complete] ${posti.length} posizioni scelte dallo staff`)
            }
            if (!posti.length) posti.push(...postiDi(signerRole))
            if (!posti.length) posti.push({ pg: sealPage, sx: sealX, sy: sealYPos, scala: 1 })

            for (const { pg, sx, sy, scala } of posti) {
                // Il sigillo si disegna sempre a 130 x 42 pt; per ingrandirlo
                // si scala tutto attorno al suo angolo in basso a sinistra.
                if (scala !== 1) {
                    pg.pushOperators(pushGraphicsState(), concatTransformationMatrix(scala, 0, 0, scala, sx * (1 - scala), sy * (1 - scala)))
                }
                // Outer rectangle
                pg.drawRectangle({
                    x: sx, y: sy, width: sealW, height: sealH,
                    borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.75,
                    color: rgb(1, 1, 1),
                })

                // Header: logo + "Verified Seal"
                const headerY = sy + sealH - 12
                if (logoImage) {
                    const hLogoH = 9
                    const hLogoW = (logoImage.width / logoImage.height) * hLogoH
                    pg.drawImage(logoImage, { x: sx + 4, y: headerY - 1, width: hLogoW, height: hLogoH })
                    const vsX = sx + 4 + hLogoW + 2
                    pg.drawText('Verified Seal', { x: vsX, y: headerY + 1, size: 4.5, font, color: sealLightGray })
                } else {
                    pg.drawText('DR7 Trust  Verified Seal', { x: sx + 4, y: headerY + 1, size: 4.5, font: fontBold, color: sealGray })
                }

                // Signer info
                const infoX = sx + 4
                const infoY = headerY - 9
                const signerDisplayName = sigRequest.signer_name || 'Firmatario'
                pg.drawText(signerDisplayName, { x: infoX, y: infoY, size: 5.5, font: fontBold, color: rgb(0.1, 0.1, 0.1) })

                // Date + time
                const dd = String(signedAt.getDate()).padStart(2, '0')
                const mo = String(signedAt.getMonth() + 1).padStart(2, '0')
                const yy = signedAt.getFullYear()
                const hh = String(signedAt.getHours()).padStart(2, '0')
                const mi = String(signedAt.getMinutes()).padStart(2, '0')
                pg.drawText(`${dd}/${mo}/${yy} — ${hh}:${mi} CET`, { x: infoX, y: infoY - 7, size: 4, font, color: sealGray })

                // Certificate ID
                pg.drawText(`ID: ${certId}`, { x: infoX, y: infoY - 13, size: 3.5, font, color: sealLightGray })

                // QR code (right side)
                const qrSize = 13
                pg.drawImage(qrImage, {
                    x: sx + sealW - qrSize - 4,
                    y: infoY - 3,
                    width: qrSize, height: qrSize,
                })

                // Footer bar
                const footerBarY = sy
                const footerBarH = 8
                pg.drawText('Verifica ', { x: sx + 4, y: footerBarY + 2, size: 3, font, color: sealLightGray })
                pg.drawText('AuditTrail', { x: sx + 4 + font.widthOfTextAtSize('Verifica ', 3), y: footerBarY + 2, size: 3, font: fontBold, color: darkGreen })

                if (logoImage) {
                    const lH = 6
                    const lW = (logoImage.width / logoImage.height) * lH
                    pg.drawImage(logoImage, {
                        x: sx + sealW - lW - 4,
                        y: footerBarY + (footerBarH - lH) / 2,
                        width: lW, height: lH,
                    })
                }

                if (scala !== 1) pg.pushOperators(popGraphicsState())

                console.log(`[signature-complete] DR7 Trust verified seal placed at x=${Math.round(sx)}, y=${Math.round(sy)}, scala=${scala}`)
            }
        }

        // Add signer full name on footer right of ALL pages (offset by signerIndex to avoid overlap)
        {
            const allPages = pdfDoc.getPages()
            const signerName = sigRequest.signer_name || 'N/A'
            const nameSize = 8
            const footerY = 15 + (signerIndex * 11) // Stack names vertically for multiple signers
            // Modello 2026: a destra c'e' "Pagina x di 10" e il testo arriva piu'
            // in basso. I nomi stanno al centro, tre per riga.
            const alCentro = !!contract && !!leggiPostiFirma(pdfDoc)

            for (const pg of allPages) {
                const { width: pageWidth } = pg.getSize()
                if (alCentro) {
                    let corpo = 6.5
                    while (corpo > 4 && font.widthOfTextAtSize(signerName, corpo) > 100) corpo -= 0.25
                    pg.drawText(signerName, {
                        x: 206 + (signerIndex % 3) * 106,
                        y: 20 - Math.floor(signerIndex / 3) * 8,
                        size: corpo,
                        font,
                        color: rgb(0.3, 0.3, 0.3),
                    })
                    continue
                }
                const nameWidth = font.widthOfTextAtSize(signerName, nameSize)
                pg.drawText(signerName, {
                    x: pageWidth - nameWidth - 30,
                    y: footerY,
                    size: nameSize,
                    font,
                    color: rgb(0.3, 0.3, 0.3),
                })
            }

            console.log(`[signature-complete] Footer name added on ${allPages.length} pages for: ${signerName} (index ${signerIndex})`)
        }

        // No extra attestation page — the DR7 Trust verified seal with QR code
        // on the contract's last page IS the attestation (same as /sign/ flow)

        // Serialize final PDF
        const signedPdfBytes = await pdfDoc.save()
        const signedPdfHash = crypto.createHash('sha256').update(Buffer.from(signedPdfBytes)).digest('hex')

        // Upload signed PDF to Supabase storage
        // 26/09/2026 — Il nome di un documento libero (es. "Huracán tecnica ")
        // finiva tale e quale nel percorso e lo storage rifiutava il file: la
        // chiave passa sempre da percorsoStorage (src/utils/nomeFileSicuro.ts).
        const fileName = percorsoStorage('signed', `${docIdentifier}_firmato_${Date.now()}.pdf`)
        const { error: uploadError } = await supabase
            .storage
            .from('contracts')
            .upload(fileName, signedPdfBytes, {
                contentType: 'application/pdf',
                upsert: false
            })

        if (uploadError) {
            // Prima questo errore non lasciava traccia: la firma falliva e lo
            // staff non sapeva perche'. Ora finisce nell'audit trail.
            await registraErroreFirma(sigRequest.id, `Salvataggio del PDF firmato non riuscito (${fileName}): ${uploadError.message}`, ipAddress, userAgent)
            return {
                statusCode: 500,
                body: JSON.stringify({ error: 'Non e stato possibile salvare il documento firmato. La firma non e stata registrata: riprova tra qualche istante o contatta DR7.', details: uploadError.message })
            }
        }

        const { data: publicUrl } = supabase.storage.from('contracts').getPublicUrl(fileName)
        const signedPdfUrl = publicUrl.publicUrl

        // Update signature request as signed. Solo da uno stato aperto: se lo
        // staff ha rinviato il contratto mentre il cliente firmava, questa
        // richiesta e' gia' 'superseded' e non deve tornare 'signed'.
        const { data: righeFirmate } = await supabase
            .from('signature_requests')
            .update({
                status: 'signed',
                signed_pdf_url: signedPdfUrl,
                signed_pdf_hash: signedPdfHash,
                signer_ip: ipAddress,
                signer_user_agent: userAgent,
                signed_at: signedAt.toISOString(),
                updated_at: signedAt.toISOString()
            })
            .eq('id', sigRequest.id)
            .in('status', STATI_APERTI)
            .select('id')
        if (!righeFirmate || righeFirmate.length === 0) {
            const { data: ora } = await supabase.from('signature_requests').select('status').eq('id', sigRequest.id).maybeSingle()
            await registraErroreFirma(sigRequest.id, `Firma non registrata: la richiesta e' passata a '${ora?.status || '?'}' durante la firma (contratto rinviato?)`, ipAddress, userAgent)
            if (ora?.status === 'signed') {
                return { statusCode: 400, body: JSON.stringify({ error: 'Il documento e gia stato firmato' }) }
            }
            return rispostaRichiestaChiusa(ora?.status)
        }

        // Update contract record (only if this is a contract-based signature)
        if (sigRequest.contract_id) {
            await supabase
                .from('contracts')
                .update({
                    signed_pdf_url: signedPdfUrl,
                    updated_at: signedAt.toISOString()
                })
                .eq('id', sigRequest.contract_id)
        }

        // Log final audit event
        await supabase.from('signature_audit_trail').insert({
            signature_request_id: sigRequest.id,
            event_type: 'document_signed',
            event_description: `Documento firmato da ${sigRequest.signer_name} (${sigRequest.signer_email})`,
            ip_address: ipAddress,
            user_agent: userAgent,
            metadata: {
                signed_at: signedAt.toISOString(),
                signed_at_rome: signedAtRome,
                original_pdf_hash: currentHash,
                signed_pdf_hash: signedPdfHash,
                signed_pdf_url: signedPdfUrl,
                document_identifier: docIdentifier,
                metodo_firma: firmaConPulsante ? 'pulsante' : 'otp',
                marketing_consent: !!marketingConsent
            }
        })

        // Save marketing consent on customer record — NEVER overwrite true with false (GDPR: consent once given is kept)
        if (marketingConsent !== undefined) {
            try {
                // Determine customer email — from booking (contract) or signer email (standalone doc)
                let customerEmail = sigRequest.signer_email || ''

                if (contract?.booking_id) {
                    const { data: booking } = await supabase
                        .from('bookings')
                        .select('customer_email, booking_details')
                        .eq('id', contract.booking_id)
                        .single()
                    customerEmail = booking?.customer_email || booking?.booking_details?.customer?.email || customerEmail
                }

                if (customerEmail) {
                    // Case-insensitive lookup
                    const { data: existingCustomer } = await supabase
                        .from('customers_extended')
                        .select('marketing_consent, email')
                        .ilike('email', customerEmail)
                        .maybeSingle()

                    const currentConsent = existingCustomer?.marketing_consent ?? null

                    // Only update if:
                    // - New consent is true (always record a yes)
                    // - OR current consent is null (no record yet — record even a no)
                    // NEVER overwrite true with false
                    if (existingCustomer && (currentConsent !== true || !!marketingConsent === true)) {
                        await supabase
                            .from('customers_extended')
                            .update({
                                marketing_consent: !!marketingConsent,
                                marketing_consent_date: signedAt.toISOString()
                            })
                            .ilike('email', customerEmail)
                        console.log(`[signature-complete] Marketing consent (${marketingConsent}) saved for ${customerEmail}`)
                    } else if (!existingCustomer) {
                        // CREATE the row so consent is persisted for future signings
                        await supabase
                            .from('customers_extended')
                            .insert({
                                email: customerEmail.toLowerCase(),
                                marketing_consent: !!marketingConsent,
                                marketing_consent_date: signedAt.toISOString()
                            })
                        console.log(`[signature-complete] Created customers_extended record for ${customerEmail} with marketing_consent=${!!marketingConsent}`)
                    } else {
                        console.log(`[signature-complete] Skipping consent update for ${customerEmail}: existing=true, new=false — kept as true`)
                    }
                }
            } catch (mcErr: any) {
                console.error('[signature-complete] Failed to save marketing consent:', mcErr.message)
            }
        }

        // ── Check if ALL signers for this contract have now signed ──
        let allSignersDone = true
        let totalSigners = 1
        let allSignerRequests: any[] = []
        if (chiaveDocumento) {
            const { data: allReqs } = await supabase
                .from('signature_requests')
                .select('id, status, signer_name, signer_email, signer_phone, signed_pdf_url, created_at')
                .eq(chiaveDocumento[0], chiaveDocumento[1])
                .in('status', ['pending', 'otp_sent', 'otp_verified', 'signed'])
                .order('created_at', { ascending: false })
            // 09/10/2026: una persona = la sua richiesta PIU' RECENTE. Una
            // richiesta vecchia rimasta aperta (link precedente a un rinvio)
            // non deve piu' bloccare l'invio del PDF a tutti i firmatari.
            const perFirmatario = new Map<string, any>()
            for (const r of allReqs || []) {
                const chi = String(r.signer_name || r.id).trim().toLowerCase().replace(/\s+/g, ' ')
                if (!perFirmatario.has(chi)) perFirmatario.set(chi, r)
            }
            allSignerRequests = Array.from(perFirmatario.values())
            totalSigners = allSignerRequests.length
            allSignersDone = allSignerRequests.length > 0 && allSignerRequests.every((r: any) => r.status === 'signed')
            console.log(`[signature-complete] ${allSignerRequests.filter((r: any) => r.status === 'signed').length}/${totalSigners} signers done. All done: ${allSignersDone}`)
        } else {
            // 2026-08-22 (segnalazione direzione: "il cliente firma il documento
            // da DR7 Trust e non riceve mai la copia firmata").
            // Causa: questa lista si popolava SOLO per le firme legate a un
            // contratto. Su un DOCUMENTO autonomo (contract_id null, caricato
            // dalla tab DR7 Trust) restava vuota, quindi il ciclo di invio piu'
            // sotto non faceva nemmeno un giro: il PDF non partiva a nessuno.
            // Il log diceva pure "All 1 signers done — sending", ma non c'era
            // nessun destinatario da scorrere.
            // Su un documento autonomo senza gruppo_firma (invii prima del
            // 14/10/2026, o un solo firmatario) il firmatario e' uno solo: se stesso.
            allSignerRequests = [{
                id: sigRequest.id,
                status: 'signed',
                signer_name: sigRequest.signer_name,
                signer_email: sigRequest.signer_email,
                signer_phone: sigRequest.signer_phone,
                signed_pdf_url: signedPdfUrl,
            }]
            totalSigners = 1
            allSignersDone = true
            console.log(`[signature-complete] Documento autonomo: unico firmatario ${sigRequest.signer_name} (${sigRequest.signer_phone || 'senza telefono'})`)
        }

        // Send signed document via WhatsApp ONLY when ALL signers have completed
        const GREEN_API_INSTANCE_ID = process.env.DR7_GREEN_API_INSTANCE_ID || process.env.GREEN_API_INSTANCE_ID
        const GREEN_API_TOKEN = process.env.DR7_GREEN_API_TOKEN || process.env.GREEN_API_TOKEN
        if (allSignersDone && GREEN_API_INSTANCE_ID && GREEN_API_TOKEN && signedPdfUrl) {
            console.log(`[signature-complete] All ${totalSigners} signers done — sending fully-signed PDF via WhatsApp`)

            // Send to ALL signers (not just the last one)
            const phonesToSend: Set<string> = new Set()
            for (const req of allSignerRequests) {
                let phone = req.signer_phone || ''
                if (!phone && contract?.booking_id) {
                    const { data: booking } = await supabase
                        .from('bookings')
                        .select('customer_phone, booking_details')
                        .eq('id', contract.booking_id)
                        .single()
                    phone = booking?.customer_phone || booking?.booking_details?.customer?.phone || ''
                }
                if (!phone && req.signer_email) {
                    const { data: cust } = await supabase
                        .from('customers_extended')
                        .select('telefono')
                        .eq('email', req.signer_email)
                        .maybeSingle()
                    phone = cust?.telefono || ''
                }
                if (phone) {
                    let cleanPhone = phone.replace(/[\s\-\+\(\)]/g, '')
                    if (cleanPhone.startsWith('00')) cleanPhone = cleanPhone.substring(2)
                    if (cleanPhone.length === 10) cleanPhone = '39' + cleanPhone
                    phonesToSend.add(cleanPhone)
                }
            }

            for (const cleanPhone of Array.from(phonesToSend)) {
                try {
                    const greenApiUrl = `https://api.greenapi.com/waInstance${GREEN_API_INSTANCE_ID}/sendFileByUrl/${GREEN_API_TOKEN}`
                    const waResponse = await fetch(greenApiUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chatId: `${cleanPhone}@c.us`,
                            urlFile: signedPdfUrl,
                            fileName: `${docIdentifier}_firmato.pdf`,
                            caption: `${contract ? 'Contratto' : 'Documento'} ${docIdentifier} firmato da tutti i firmatari - DR7`
                        })
                    })
                    const waResult = await waResponse.json()
                    if (waResponse.ok && !waResult.error) {
                        console.log(`[signature-complete] Fully-signed PDF sent to ${cleanPhone}:`, waResult.idMessage)
                    } else {
                        console.error(`[signature-complete] WhatsApp send failed for ${cleanPhone}:`, waResult)
                    }
                } catch (waErr: any) {
                    console.error(`[signature-complete] WhatsApp send failed for ${cleanPhone}:`, waErr.message)
                }
            }

            // Also send a copy to owner via DR7 Trust's Green API
            const TRUSTERA_INSTANCE = process.env.GREEN_API_INSTANCE_ID
            const TRUSTERA_TOKEN = process.env.GREEN_API_TOKEN
            const ownerPhone = process.env.TRUSTERA_OWNER_WHATSAPP || '393457905205'
            if (TRUSTERA_INSTANCE && TRUSTERA_TOKEN && TRUSTERA_INSTANCE !== GREEN_API_INSTANCE_ID) {
                try {
                    const dr7trustUrl = `https://api.greenapi.com/waInstance${TRUSTERA_INSTANCE}/sendFileByUrl/${TRUSTERA_TOKEN}`
                    const ownerRes = await fetch(dr7trustUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chatId: `${ownerPhone}@c.us`,
                            urlFile: signedPdfUrl,
                            fileName: `${docIdentifier}_firmato.pdf`,
                            caption: `✅ Contratto ${docIdentifier} — firmato da tutti (${totalSigners} firmatari)`
                        })
                    })
                    const ownerResult = await ownerRes.json()
                    if (ownerRes.ok && ownerResult.idMessage) {
                        console.log('[signature-complete] Owner copy sent via DR7 Trust WhatsApp:', ownerResult.idMessage)
                    } else {
                        console.warn('[signature-complete] DR7 Trust owner copy failed:', ownerResult)
                    }
                } catch (ownerErr: any) {
                    console.warn('[signature-complete] DR7 Trust owner copy error:', ownerErr.message)
                }
            }
        } else if (!allSignersDone) {
            const signedCount = allSignerRequests.filter((r: any) => r.status === 'signed').length
            console.log(`[signature-complete] ${signedCount}/${totalSigners} signed — waiting for remaining signers before sending PDF`)
        }

        // Dual-write to DR7 Trust Supabase — copy signed document + marketing consent
        try {
            await supabaseTrustera.from('signed_documents_log').insert({
                source: contract ? 'dr7_contract' : 'dr7_standalone',
                document_name: contract ? (contract.contract_number || 'N/A') : (sigRequest.document_name || 'documento'),
                signer_name: sigRequest.signer_name,
                signer_email: sigRequest.signer_email,
                signed_pdf_url: signedPdfUrl,
                signed_at: signedAt.toISOString(),
                original_pdf_hash: currentHash,
                signed_pdf_hash: signedPdfHash,
                signer_ip: ipAddress,
                marketing_consent: marketingConsent !== undefined ? !!marketingConsent : null,
                metadata: {
                    document_identifier: docIdentifier,
                    booking_id: contract?.booking_id || null,
                    contract_id: sigRequest.contract_id || null,
                }
            })
            console.log('[signature-complete] Signed doc copied to DR7 Trust DB')

            // Mirror marketing consent to DR7 Trust
            if (marketingConsent !== undefined && sigRequest.signer_email) {
                const email = sigRequest.signer_email.toLowerCase()
                const { data: existing } = await supabaseTrustera
                    .from('marketing_consents')
                    .select('marketing_consent')
                    .eq('email', email)
                    .maybeSingle()

                if (existing) {
                    // Never overwrite true with false (GDPR)
                    if (existing.marketing_consent !== true || !!marketingConsent === true) {
                        await supabaseTrustera.from('marketing_consents').update({
                            marketing_consent: !!marketingConsent,
                            consent_date: signedAt.toISOString(),
                            name: sigRequest.signer_name,
                            updated_at: signedAt.toISOString(),
                        }).eq('email', email)
                    }
                } else {
                    await supabaseTrustera.from('marketing_consents').insert({
                        email,
                        name: sigRequest.signer_name,
                        marketing_consent: !!marketingConsent,
                        consent_date: signedAt.toISOString(),
                        source: contract ? 'dr7_contract' : 'dr7_standalone',
                    })
                }
            }
        } catch (syncErr: any) {
            console.warn('[signature-complete] DR7 Trust sync failed (non-blocking):', syncErr.message)
        }

        // Auto-send to CARGOS via admin panel (only after ALL signers done)
        if (allSignersDone && contract?.booking_id) {
            try {
                const cargosRes = await fetch('https://platform.dr7ai.com/.netlify/functions/cargos-auto-trigger', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Cargos-Key': process.env.CARGOS_TRIGGER_KEY || 'dr7-cargos-auto-2024'
                    },
                    body: JSON.stringify({ bookingId: contract.booking_id })
                })
                const cargosResult = await cargosRes.json()
                if (cargosResult.success) {
                    console.log('[signature-complete] ✅ Contract auto-sent to CARGOS via admin')
                } else {
                    console.warn('[signature-complete] ⚠️ CARGOS auto-send failed:', cargosResult.error)
                }
            } catch (cargosErr: any) {
                console.error('[signature-complete] ⚠️ CARGOS trigger error:', cargosErr.message)
            }
        }

        return {
            statusCode: 200,
            body: JSON.stringify({
                success: true,
                message: 'Documento firmato con successo',
                signedPdfUrl,
                signedAt: signedAtRome
            })
        }
    } catch (error: any) {
        console.error('Error in signature-complete:', error)
        if (richiestaId) {
            await registraErroreFirma(richiestaId, `Errore durante la firma: ${error?.message || String(error)}`, ipRichiesta, uaRichiesta)
        }
        return {
            statusCode: 500,
            body: JSON.stringify({ error: 'Errore nella firma del documento', details: error.message })
        }
    }
}
