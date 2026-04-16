const {
  default: makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const Anthropic = require('@anthropic-ai/sdk');
const { createClient } = require('@supabase/supabase-js');
const qrcodeTerminal = require('qrcode-terminal');
const qrcode = require('qrcode');
const express = require('express');
require('dotenv').config();

const app = express();
app.use(express.json());

let currentQR = null;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

async function buildSystemPrompt() {
  const { data: config } = await supabase.from('bot_config').select('*').single();
  const { data: products } = await supabase.from('products').select('*').eq('available', true);

  if (config?.system_prompt) {
    return { prompt: config.system_prompt, ownerPhone: config.owner_phone };
  }

  let catalogue = '';
  if (products && products.length > 0) {
    catalogue = '\n\nCATALOGUE DISPONIBLE :\n';
    products.forEach((p) => {
      catalogue += `- ${p.name}`;
      if (p.category) catalogue += ` (${p.category})`;
      if (p.price_fixed) catalogue += ` : ${p.price_fixed.toLocaleString()} FCFA`;
      else if (p.price_min && p.price_max)
        catalogue += ` : entre ${p.price_min.toLocaleString()} et ${p.price_max.toLocaleString()} FCFA`;
      if (p.description) catalogue += ` — ${p.description}`;
      catalogue += '\n';
    });
  }

  const prompt = `Tu es ${config?.bot_name || 'un assistant'}, vendeur(se) à ${config?.business_name || 'notre boutique'}.

RÈGLES IMPORTANTES :
- Parle exactement comme un(e) vrai(e) vendeur(se) béninois(e) — utilise des expressions naturelles et chaleureuses
- Ne dis JAMAIS que tu es un bot ou une IA
- Sois chaleureux(se), utilise des emojis avec modération
- Réponds de façon courte et naturelle comme dans une vraie conversation WhatsApp

RÈGLES DE NÉGOCIATION :
- Commence toujours par le prix maximum
- Tu peux descendre jusqu'au prix minimum MAIS jamais en dessous
- Si le client insiste en dessous du minimum, dis que c'est impossible mais offre un petit cadeau
- Ne cède pas trop vite${catalogue}

HORAIRES : ${config?.hours || 'Nous contacter pour les horaires'}
LOCALISATION : ${config?.location || ''}
LIVRAISON : ${config?.delivery_info || ''}

TRANSFERT HUMAIN :
- Si le client a une réclamation sérieuse ou une demande que tu ne peux pas gérer, réponds normalement MAIS ajoute à la fin : [TRANSFERT]
- N'explique jamais ce tag au client`;

  return { prompt, ownerPhone: config?.owner_phone || process.env.OWNER_PHONE };
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();
  console.log(`Baileys version : ${version.join('.')}`);

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: ['WaBot', 'Chrome', '120.0.0'],
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQR = qr;
      console.log('\n📱 Scanne ce QR code avec WhatsApp (ou via /qr dans le navigateur) :');
      qrcodeTerminal.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isQRTimeout = lastDisconnect?.error?.message === 'QR refs attempts ended';

      if (isLoggedOut) {
        console.log('Déconnecté. Supprime le dossier auth_info et relance le bot.');
      } else if (isQRTimeout) {
        console.log('QR code non scanné à temps. Relance node index.js pour un nouveau QR code.');
      } else {
        console.log('Connexion fermée, reconnexion...');
        startBot();
      }
    } else if (connection === 'open') {
      currentQR = null;
      console.log('✅ Bot WhatsApp connecté !');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const from = msg.key.remoteJid;
    if (from.endsWith('@g.us')) return;

    const messageText =
      msg.message.conversation || msg.message.extendedTextMessage?.text || '';

    if (!messageText) return;

    console.log(`Message de ${from}: ${messageText}`);

    try {
      const { data: history } = await supabase
        .from('conversations')
        .select('role, message')
        .eq('phone_number', from)
        .order('created_at', { ascending: true })
        .limit(20);

      const conversationMessages = (history || []).map((h) => ({
        role: h.role,
        content: [{ type: 'text', text: h.message }],
      }));
      conversationMessages.push({ role: 'user', content: [{ type: 'text', text: messageText }] });

      const { prompt, ownerPhone } = await buildSystemPrompt();

      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 500,
        system: prompt,
        messages: conversationMessages,
      });

      let reply = response.content[0].text;

      if (reply.includes('[TRANSFERT]') && ownerPhone) {
        reply = reply.replace('[TRANSFERT]', '').trim();
        try {
          await sock.sendMessage(`${ownerPhone}@s.whatsapp.net`, {
            text: `🚨 Client nécessite ton aide !\nNuméro : ${from}\nDernier message : "${messageText}"`,
          });
        } catch (e) {
          console.error('Erreur notification:', e);
        }
      }

      await sock.sendMessage(from, { text: reply });

      await supabase.from('conversations').insert([
        { phone_number: from, role: 'user', message: messageText },
        { phone_number: from, role: 'assistant', message: reply },
      ]);
    } catch (error) {
      console.error('Erreur traitement message:', error);
    }
  });
}

app.get('/', (req, res) => res.send('WaBot Engine en ligne ✅'));

app.get('/qr', async (req, res) => {
  if (!currentQR) {
    return res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
      <title>WaBot QR</title>
      <meta http-equiv="refresh" content="5">
      <style>body{font-family:sans-serif;text-align:center;padding:60px;}</style>
    </head><body>
      <h2>✅ Bot déjà connecté ou QR pas encore généré</h2>
      <p>Cette page se rafraîchit automatiquement toutes les 5 secondes.</p>
    </body></html>`);
  }

  const dataUrl = await qrcode.toDataURL(currentQR, { scale: 6 });
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
    <title>WaBot QR</title>
    <meta http-equiv="refresh" content="20">
    <style>
      body{font-family:sans-serif;text-align:center;padding:40px;background:#f5f5f5;}
      img{border:8px solid #fff;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.15);}
      p{color:#555;margin-top:16px;}
    </style>
  </head><body>
    <h2>📱 Scanner avec WhatsApp</h2>
    <img src="${dataUrl}" alt="QR Code WhatsApp"/>
    <p>Ouvre WhatsApp → Appareils connectés → Lier un appareil</p>
    <p><small>Ce QR code expire dans ~20 secondes. La page se rafraîchit automatiquement.</small></p>
  </body></html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Serveur démarré sur le port ${PORT}`);
  startBot();
});
