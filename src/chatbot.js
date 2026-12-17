/**
 * CS Sports & Nutrition — Automated WhatsApp Customer Support Chatbot
 * Handles common customer questions, catalog queries, delivery/COD info,
 * order tracking help, store timings, and gym/bulk inquiries.
 */

const WEBSITE_URL = process.env.WEBSITE_URL || 'https://cssportsnutrition.com';
const SUPPORT_PHONE = process.env.SUPPORT_PHONE || '+91 9582340505';

const WELCOME_MENU = `💪 *Welcome to CS Sports & Nutrition!* 🏋️‍♂️

India's trusted destination for *100% Authentic Supplements, Sports Nutrition & Gym Gear*.

Please reply with a number *(1-6)* or type your question:

*1️⃣ Supplements & Product Catalog*
*2️⃣ Authenticity & Brand Guarantee*
*3️⃣ Shipping, COD & Payment Info*
*4️⃣ Order Tracking & Status Help*
*5️⃣ Store Location & Timings*
*6️⃣ Bulk / Gym Orders & Support*

🌐 Shop Online: ${WEBSITE_URL}
_Reply *0* or *Menu* anytime to see these options again._`;

const CHATBOT_DATA = {
  1: {
    id: 'catalog',
    title: 'Supplements & Product Catalog',
    text: `🛒 *Supplements & Product Catalog*

We stock a complete range of authentic fitness & sports nutrition products:
• *Whey Protein & Whey Isolate*
• *Mass Gainers & Weight Gainers*
• *Creatine Monohydrate & Micronized*
• *Pre-Workouts, BCAA & EAA*
• *Multivitamins, Fish Oil & Wellness*
• *Gym Shakers, Belts & Accessories*

🔥 Browse live prices, flavours & sizes:
👉 ${WEBSITE_URL}/products

Need a recommendation based on your goal (muscle gain / fat loss / strength)? Just reply with your goal or call *${SUPPORT_PHONE}*!

_Reply *0* for Main Menu._`
  },
  2: {
    id: 'authenticity',
    title: 'Authenticity & Brand Guarantee',
    text: `✅ *100% Authentic & Sealed Products*

At *CS Sports & Nutrition*, your health comes first:
• Direct sourcing from *authorized importers & brands*
• *Scratch-code / batch verification* supported
• *Proper GST Invoice* with every order
• Temperature-controlled storage & fresh stock

If you want to verify any product or batch before ordering, call or WhatsApp us at *${SUPPORT_PHONE}*.

_Reply *0* for Main Menu._`
  },
  3: {
    id: 'shipping',
    title: 'Shipping, COD & Payment Info',
    text: `🚚 *Shipping, COD & Payment Options*

• *Free Delivery* on orders of *₹1,000 and above* 🎉
• *₹100 flat shipping* on orders below ₹1,000
• *Payment Modes:*
  - UPI, Debit/Credit Card & NetBanking (via Razorpay)
  - *Cash on Delivery (COD)* available at checkout
• Orders are packed securely and dispatched promptly after confirmation.

🛒 Place your order anytime at: ${WEBSITE_URL}

_Reply *0* for Main Menu._`
  },
  4: {
    id: 'orders',
    title: 'Order Tracking & Status Help',
    text: `📦 *Order Tracking & Status Updates*

• You receive *automatic WhatsApp & Email updates* as soon as your order status changes (*Pending → Printed → Packed → Shipped → Delivered*).
• You can also view all your orders anytime at:
👉 ${WEBSITE_URL}/my/orders

Need help with an existing order? Please share your *Order ID* or registered *Mobile Number* here, or call *${SUPPORT_PHONE}*.

_Reply *0* for Main Menu._`
  },
  5: {
    id: 'store',
    title: 'Store Location & Timings',
    text: `📍 *CS Sports & Nutrition — Store & Contact*

• *Brand:* CS Sports & Nutrition
• *Support & Order Desk:* ${SUPPORT_PHONE}
• *Website:* ${WEBSITE_URL}
• *Support Hours:* Monday – Sunday, 10:00 AM – 8:30 PM

For store visit directions or same-day local pickup availability, please call *${SUPPORT_PHONE}*.

_Reply *0* for Main Menu._`
  },
  6: {
    id: 'support',
    title: 'Bulk / Gym Orders & Direct Support',
    text: `🤝 *Bulk / Gym & Coach Inquiries + Support*

Running a gym, coaching athletes, or ordering in bulk? We offer special pricing for:
• *Gym Owners & Fitness Studios*
• *Certified Trainers & Coaches*
• *Bulk Supplement Combos*

📞 Call / WhatsApp Desk: *${SUPPORT_PHONE}*
🌐 Visit: ${WEBSITE_URL}

Our team will assist you shortly!

_Reply *0* for Main Menu._`
  }
};

function getBotResponse(userText) {
  if (!userText || typeof userText !== 'string') {
    return {
      text: WELCOME_MENU,
      menuId: 'welcome',
      title: 'Welcome Menu'
    };
  }

  const text = userText.trim().toLowerCase();

  // Exact menu / greeting triggers
  if (
    text === '0' ||
    text === 'menu' ||
    text === 'hi' ||
    text === 'hii' ||
    text === 'hiii' ||
    text === 'hello' ||
    text === 'hey' ||
    text === 'namaste' ||
    text === 'start' ||
    text === 'help' ||
    /^(hi+|hello+|hey+|good\s*(morning|afternoon|evening))\b/.test(text)
  ) {
    return {
      text: WELCOME_MENU,
      menuId: 'welcome',
      title: 'Welcome Menu'
    };
  }

  // Exact option number 1-6
  if (/^[1-6]$/.test(text)) {
    const item = CHATBOT_DATA[text];
    return {
      text: item.text,
      menuId: item.id,
      title: item.title
    };
  }

  // Keyword matching for simple customer messages
  if (
    /protein|whey|isolate|gainer|creatine|bcaa|eaa|pre[\s-]*workout|vitamin|fish oil|omega|shaker|belt|supplement|product|catalog|catalogue|price|rate|buy|flavour|flavor/.test(
      text
    )
  ) {
    return { text: CHATBOT_DATA[1].text, menuId: CHATBOT_DATA[1].id, title: CHATBOT_DATA[1].title };
  }

  if (/authentic|original|genuine|fake|duplicate|verify|batch|gst|bill|invoice|brand/.test(text)) {
    return { text: CHATBOT_DATA[2].text, menuId: CHATBOT_DATA[2].id, title: CHATBOT_DATA[2].title };
  }

  if (/ship|delivery|cod|cash on delivery|free delivery|charge|payment|upi|razorpay|card|pay/.test(text)) {
    return { text: CHATBOT_DATA[3].text, menuId: CHATBOT_DATA[3].id, title: CHATBOT_DATA[3].title };
  }

  if (/order|track|tracking|status|dispatch|packed|shipped|delivered|cancel|refund|return/.test(text)) {
    return { text: CHATBOT_DATA[4].text, menuId: CHATBOT_DATA[4].id, title: CHATBOT_DATA[4].title };
  }

  if (/address|location|store|shop|where|timing|open|close|hours|pickup|faridabad/.test(text)) {
    return { text: CHATBOT_DATA[5].text, menuId: CHATBOT_DATA[5].id, title: CHATBOT_DATA[5].title };
  }

  if (/bulk|wholesale|gym|trainer|coach|dealer|contact|phone|call|number|agent|human|talk/.test(text)) {
    return { text: CHATBOT_DATA[6].text, menuId: CHATBOT_DATA[6].id, title: CHATBOT_DATA[6].title };
  }

  if (/^(thanks|thank you|thx|ty|ok|okay|bye|goodbye)/.test(text)) {
    return {
      text: `🙏 Thank you for contacting *CS Sports & Nutrition*!\n\nHave a great workout! 💪\nReply *0* anytime if you need help, or visit ${WEBSITE_URL}.`,
      menuId: 'thanks',
      title: 'Closing Reply'
    };
  }

  return {
    text: `Thank you for messaging *CS Sports & Nutrition*! 💪\n\nI didn't quite catch that, or a team member will get back to you soon.\n\nMeanwhile, please reply *0* to view our *Quick Help Menu* (Supplements, COD/Delivery, Order Status, Store Info) or call us at *${SUPPORT_PHONE}*.`,
    menuId: 'fallback',
    title: 'Fallback Reply'
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWithRetry(sock, jid, content, meta = {}) {
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const liveSock = typeof meta.getLiveSocket === 'function' ? meta.getLiveSocket() : sock;
      const targetSock = liveSock || sock;
      if (!targetSock) throw new Error('No active WhatsApp socket');
      await targetSock.sendMessage(jid, content);
      return;
    } catch (err) {
      const isLast = attempt === maxAttempts;
      if (isLast) throw err;
      await sleep(700);
    }
  }
}

async function handleChatbotMessage(sock, fromJid, messageText, meta = {}) {
  const response = getBotResponse(messageText);
  await sendWithRetry(sock, fromJid, { text: response.text }, meta);
  console.log(`[CHATBOT] Replied (${response.menuId}) to ${fromJid}`);
}

module.exports = {
  handleChatbotMessage,
  getBotResponse,
  CHATBOT_DATA,
  WELCOME_MENU
};
