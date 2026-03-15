// server.js
const express = require('express');
const morgan = require('morgan');
const cors = require('cors');

// Настройки
const PORT = process.env.PORT || 3000;


// Конфиг для Payments Apps API — ЗАМЕНИ на реальные значения
const PAYMENTS_API_VERSION = '2026-01'; // должен совпадать с api_version в shopify.extension.toml

// TODO: подставь реальные значения или подгружай из ENV
const SHOP_DOMAIN = process.env.SHOP_DOMAIN || 'tbi-plus-dev-store.myshopify.com';
let PAYMENTS_ACCESS_TOKEN = process.env.PAYMENTS_ACCESS_TOKEN || 'shpua_4781e5fee9386593cd80b9f0fe094eee';


async function callPaymentsAppsAPI({ shopDomain, accessToken, query, variables }) {
  const url = `https://${shopDomain}/payments_apps/api/${PAYMENTS_API_VERSION}/graphql.json`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken
    },
    body: JSON.stringify({
      query,
      variables
    })
  });

  const json = await response.json();

  if (!response.ok) {
    console.error('Payments Apps API HTTP error:', response.status, json);
    throw new Error(`Payments Apps API HTTP error: ${response.status}`);
  }

  if (json.errors) {
    console.error('Payments Apps API GraphQL errors:', json.errors);
    throw new Error('Payments Apps API GraphQL errors');
  }

  return json.data;
}

const PAYMENT_SESSION_RESOLVE_MUTATION = `
  mutation PaymentSessionResolve($id: ID!) {
    paymentSessionResolve(id: $id) {
      paymentSession {
        id
        state {
          ... on PaymentSessionStateResolved {
            code
          }
        }
        nextAction {
          action
          context {
            ... on PaymentSessionActionsRedirect {
              redirectUrl
            }
          }
        }
        authorizationExpiresAt
        pendingExpiresAt
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PAYMENT_SESSION_REJECT_MUTATION = `
  mutation PaymentSessionReject($id: ID!, $reason: PaymentSessionRejectionReasonInput!) {
    paymentSessionReject(id: $id, reason: $reason) {
      paymentSession {
        id
        state {
          ... on PaymentSessionStateRejected {
            code
            reason
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const app = express();

// In-memory "база данных" для мока
const db = {
  paymentSessions: {}, // { [sessionId]: { ...data } }
  refunds: [],         // список всех refund-запросов
  captures: [],        // список всех capture-запросов
  voids: [],           // список всех void-запросов
  rejects: []          // список всех reject-запросов
};

// Мидлвары
app.use(morgan('dev'));
app.use(cors());


app.use(express.json());
app.use(express.urlencoded({ extended: true })); // нужно для POST-форм

// Простая проверка, что сервер жив
app.get('/', (req, res) => {
  res.send('Shopify Payments Mock Server is running');
});

// Дополнительный endpoint, чтобы из браузера увидеть текущее состояние "БД"
app.get('/debug/state', (req, res) => {
  res.json(db);
});













/**
 * БАНК: страница оформления кредита
 *
 * Shopify будет редиректить покупателя на этот URL, когда тот выберет ваш метод оплаты.
 * Ожидаем в query:
 * - sessionId  (ID payment session, который вы сохранили в db.paymentSessions)
 * - returnUrl  (URL в Shopify, куда нужно вернуть покупателя после завершения)
 *
 * Пример:
 *   https://your-app.com/bank?sessionId=sess_123&returnUrl=https%3A%2F%2Fshop.myshopify.com%2F...
 */
app.get('/bank', (req, res) => {
  const { sessionId, returnUrl } = req.query;

  if (!sessionId) {
    return res.status(400).send('Missing required query parameter: sessionId');
  }

  const session = db.paymentSessions[sessionId];
  const amount = session?.amount || '100.00';
  const currency = session?.currency || 'USD';

  res.send(`
    <html>
      <head>
        <title>Банк - Оформление кредита</title>
      </head>
      <body>
        <h1>Банк: оформление кредита</h1>

        <p>Session ID: <strong>${sessionId}</strong></p>
        <p>Сумма кредита: <strong>${amount} ${currency}</strong></p>

        ${
          returnUrl
            ? `<p>После завершения мы вернём вас обратно в Shopify по адресу:<br/><code>${returnUrl}</code></p>`
            : `<p><strong>ВНИМАНИЕ:</strong> returnUrl не передан. Для теста мы будем редиректить на локальные /thank-you или /payment-failed.</p>`
        }

        <p>Предполагаем, что мерчант уже зарегистрирован в банке, а здесь мы оформляем кредит покупателю.</p>

        <form action="/bank/approve" method="POST" style="margin-bottom: 1em;">
          <input type="hidden" name="sessionId" value="${sessionId}" />
          <input type="hidden" name="returnUrl" value="${returnUrl || ''}" />
          <button type="submit">Одобрить кредит и провести оплату</button>
        </form>

        <form action="/bank/reject" method="POST">
          <input type="hidden" name="sessionId" value="${sessionId}" />
          <input type="hidden" name="returnUrl" value="${returnUrl || ''}" />
          <button type="submit">Отказать в кредите</button>
        </form>

        <p><a href="/debug/state" target="_blank">Посмотреть debug state</a></p>
      </body>
    </html>
  `);
});

/**
 * БАНК: одобрить кредит
 *
 * Здесь мы:
 * 1) Обновляем статус payment session у нас.
 * 2) "Симулируем" перевод денег.
 * 3) (ПОЗЖЕ) вызовем Payments Apps API (paymentSessionResolve/Charge).
 * 4) Редиректим покупателя:
 *    - если есть returnUrl → туда (обратно в Shopify),
 *    - иначе (для локального теста) → на /thank-you.
 */
app.post('/bank/approve', async (req, res) => {
  const { sessionId, returnUrl } = req.body;
  console.log('=== [bank] APPROVE for sessionId:', sessionId, 'returnUrl:', returnUrl);

  if (!sessionId) {
    return res.status(400).send('sessionId is required');
  }

  // 1. Обновляем/создаём сессию в нашей "БД"
  const session = db.paymentSessions[sessionId] || {
    sessionId,
    amount: '100.00',
    currency: 'USD',
    createdAt: new Date().toISOString()
  };

  session.status = 'APPROVED';
  session.creditApprovedAt = new Date().toISOString();
  session.moneyTransferred = true;

  db.paymentSessions[sessionId] = session;

  // 2. ВЫЗОВ Payments Apps API: paymentSessionResolve
  try {
    // ВАЖНО: sessionId здесь должен быть GID payment session из Shopify
    const data = await callPaymentsAppsAPI({
      shopDomain: SHOP_DOMAIN,
      accessToken: PAYMENTS_ACCESS_TOKEN,
      query: PAYMENT_SESSION_RESOLVE_MUTATION,
      variables: {
        id: sessionId
      }
    });

    const result = data.paymentSessionResolve;
    if (result.userErrors && result.userErrors.length > 0) {
      console.error('paymentSessionResolve userErrors:', result.userErrors);
      // Для простоты вернём 500 и текст, в реале можно показать красивую страницу
      return res.status(500).send('Error resolving payment session: ' + JSON.stringify(result.userErrors));
    }

    console.log('paymentSessionResolve OK:', result.paymentSession?.state);

  } catch (err) {
    console.error('Error calling paymentSessionResolve:', err);
    // В реальной жизни — аккуратнее обрабатывать и показывать понятный экран
    return res.status(500).send('Internal error while resolving payment session');
  }

  // 3. Редиректим покупателя обратно
  if (returnUrl) {
    return res.redirect(returnUrl);
  } else {
    return res.redirect(`/thank-you?sessionId=${encodeURIComponent(sessionId)}`);
  }
});


/**
 * БАНК: отказать в кредите
 *
 * 1) Обновляем статус payment session у нас.
 * 2) (ПОЗЖЕ) вызовем Payments Apps API (paymentSessionReject).
 * 3) Редиректим покупателя:
 *    - если есть returnUrl → туда,
 *    - иначе (для локального теста) → на /payment-failed.
 */
app.post('/bank/reject', async (req, res) => {
  const { sessionId, returnUrl } = req.body;
  console.log('=== [bank] REJECT for sessionId:', sessionId, 'returnUrl:', returnUrl);

  if (!sessionId) {
    return res.status(400).send('sessionId is required');
  }

  const session = db.paymentSessions[sessionId] || {
    sessionId,
    amount: '100.00',
    currency: 'USD',
    createdAt: new Date().toISOString()
  };

  session.status = 'REJECTED_BY_BANK';
  session.creditRejectedAt = new Date().toISOString();
  db.paymentSessions[sessionId] = session;

  // ВЫЗОВ Payments Apps API: paymentSessionReject
  try {
    const reason = {
      // code должен быть значением enum PaymentSessionStateRejectedReason
      // Для примера используем GENERIC: проверь точное имя в доках / GraphQL schema
      code: 'PROCESSING_ERROR',
      merchantMessage: 'Credit application was rejected by the bank.'
    };

    const data = await callPaymentsAppsAPI({
      shopDomain: SHOP_DOMAIN,
      accessToken: PAYMENTS_ACCESS_TOKEN,
      query: PAYMENT_SESSION_REJECT_MUTATION,
      variables: {
        id: sessionId,
        reason
      }
    });

    const result = data.paymentSessionReject;
    if (result.userErrors && result.userErrors.length > 0) {
      console.error('paymentSessionReject userErrors:', result.userErrors);
      return res.status(500).send('Error rejecting payment session: ' + JSON.stringify(result.userErrors));
    }

    console.log('paymentSessionReject OK:', result.paymentSession?.state);

  } catch (err) {
    console.error('Error calling paymentSessionReject:', err);
    return res.status(500).send('Internal error while rejecting payment session');
  }

  if (returnUrl) {
    return res.redirect(returnUrl);
  } else {
    return res.redirect(`/payment-failed?sessionId=${encodeURIComponent(sessionId)}`);
  }
});


















app.post('/payments/session', (req, res) => {
  console.log('=== [payment_session_url] /payments/session called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const body = req.body;

  const sessionId =
    body.gid ||
    body.id ||
    body.session_id ||
    `session_${Date.now()}`;
    

  const amount = body.amount?.amount || body.amount || '0.00';
  const currency = body.amount?.currency || body.currency || 'USD';

  // Можно попробовать вытащить cancel_url как returnUrl (если есть)
  const returnUrlFromBody = body.cancel_url || body.cancelUrl || '';

  // Сохраняем payment session в нашей in-memory "БД"
  db.paymentSessions[sessionId] = {
    sessionId,
    amount,
    currency,
    status: 'CREATED',
    raw: body,
    createdAt: new Date().toISOString()
  };

  // Строим URL страницы банка
  // Здесь используем внешний URL твоего приложения (домен/туннель, который ты дал в настройках extension)
  const appBaseUrl = process.env.APP_BASE_URL || 'https://unpeevishly-sniffiest-lacey.ngrok-free.dev'; // ЗАМЕНИ на реальный
  const bankUrl = new URL('/bank', appBaseUrl);
  bankUrl.searchParams.set('sessionId', sessionId);

  // Если хочешь уже сейчас передавать returnUrl:
  if (returnUrlFromBody) {
    bankUrl.searchParams.set('returnUrl', returnUrlFromBody);
  }

  console.log('Responding with redirect_url:', bankUrl.toString());

  // ВАЖНО: Shopify ждёт 2xx и JSON с redirect_url
  res.status(200).json({
    redirect_url: bankUrl.toString()
  });
});

/**
 * MOCK: refund_session_url
 *
 * Shopify будет слать сюда POST, когда мерчант делает возврат в админке.
 */
app.post('/payments/refund', (req, res) => {
  console.log('=== [refund_session_url] /payments/refund called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const { sessionId, refundId, amount, currency, ...rest } = req.body;

  db.refunds.push({
    sessionId,
    refundId: refundId || `refund_${Date.now()}`,
    amount,
    currency,
    raw: req.body,
    createdAt: new Date().toISOString()
  });

  res.status(200).json({
    ok: true,
    message: 'Mock refund received',
    storedRefundId: refundId || `refund_${Date.now()}`
  });
});

/**
 * MOCK: capture_session_url
 *
 * Shopify будет слать сюда POST, когда мерчант делает capture (списание по авторизации).
 */
app.post('/payments/capture', (req, res) => {
  console.log('=== [capture_session_url] /payments/capture called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const { sessionId, captureId, amount, currency, ...rest } = req.body;

  db.captures.push({
    sessionId,
    captureId: captureId || `capture_${Date.now()}`,
    amount,
    currency,
    raw: req.body,
    createdAt: new Date().toISOString()
  });

  if (sessionId && db.paymentSessions[sessionId]) {
    db.paymentSessions[sessionId].status = 'CAPTURED';
  }

  res.status(200).json({
    ok: true,
    message: 'Mock capture received',
    storedCaptureId: captureId || `capture_${Date.now()}`
  });
});

/**
 * MOCK: void_session_url
 *
 * Shopify будет слать сюда POST, когда мерчант делает void (отмена авторизации).
 */
app.post('/payments/void', (req, res) => {
  console.log('=== [void_session_url] /payments/void called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const { sessionId, voidId, ...rest } = req.body;

  db.voids.push({
    sessionId,
    voidId: voidId || `void_${Date.now()}`,
    raw: req.body,
    createdAt: new Date().toISOString()
  });

  if (sessionId && db.paymentSessions[sessionId]) {
    db.paymentSessions[sessionId].status = 'VOIDED';
  }

  res.status(200).json({
    ok: true,
    message: 'Mock void received',
    storedVoidId: voidId || `void_${Date.now()}`
  });
});

/**
 * Дополнительный mock endpoint для "reject" (отказ по платёжной сессии).
 * Это не обязательный URL конфигурации extension, просто удобная заглушка.
 */

app.post('/payments/reject', (req, res) => {
  console.log('=== [reject_mock] /payments/reject called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const { sessionId, reason, ...rest } = req.body;

  db.rejects.push({
    sessionId,
    reason: reason || 'Mock reason',
    raw: req.body,
    createdAt: new Date().toISOString()
  });

  if (sessionId && db.paymentSessions[sessionId]) {
    db.paymentSessions[sessionId].status = 'REJECTED';
  }

  res.status(200).json({
    ok: true,
    message: 'Mock reject stored'
  });
});


app.post('/token', (req, res) => {
  const { token, ...rest } = req.body;

   console.log('=== token ===', token);
   PAYMENTS_ACCESS_TOKEN = token
  res.status(200).json({
    ok: true,
    message: 'token stored'
  });
});


app.listen(PORT, () => {
  console.log(`Shopify Payments Mock Server listening on port ${PORT}`);
});