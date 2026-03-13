// server.js
const express = require('express');
const morgan = require('morgan');
const cors = require('cors');

// Настройки
const PORT = process.env.PORT || 3000;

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
app.post('/bank/approve', (req, res) => {
  const { sessionId, returnUrl } = req.body;
  console.log('=== [bank] APPROVE for sessionId:', sessionId, 'returnUrl:', returnUrl);

  if (!sessionId) {
    return res.status(400).send('sessionId is required');
  }

  // Обновляем/создаём сессию в "БД"
  const session = db.paymentSessions[sessionId] || {
    sessionId,
    amount: '100.00',
    currency: 'USD',
    createdAt: new Date().toISOString()
  };

  session.status = 'APPROVED';
  session.creditApprovedAt = new Date().toISOString();
  session.moneyTransferred = true; // имитация перевода денег

  db.paymentSessions[sessionId] = session;

  // TODO: сюда позже добавим реальный вызов Payments Apps API:
  //       paymentSessionResolve / paymentSessionCharge

  // Редиректим покупателя обратно
  if (returnUrl) {
    // В реальной интеграции сюда Shopify ожидает вернуться
    return res.redirect(returnUrl);
  } else {
    // Для локального теста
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
app.post('/bank/reject', (req, res) => {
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

  // TODO: сюда позже добавим реальный вызов Payments Apps API:
  //       paymentSessionReject

  if (returnUrl) {
    return res.redirect(returnUrl);
  } else {
    return res.redirect(`/payment-failed?sessionId=${encodeURIComponent(sessionId)}`);
  }
});

















/**
 * MOCK: payment_session_url
 *
 * Shopify будет слать сюда POST, когда покупатель выберет твой способ оплаты.
 * Ожидаем, что в теле будет хотя бы sessionId (для мока).
 */
app.post('/payments/session', (req, res) => {
  console.log('=== [payment_session_url] /payments/session called ===');
  console.log('Headers:', req.headers);
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const { sessionId, amount, currency, ...rest } = req.body;

  if (!sessionId) {
    // В реальности тут можно возвращать ошибку, но для мока просто подсветим проблему
    console.warn('No sessionId in /payments/session body');
  }

  // Сохраняем "payment session" в памяти
  db.paymentSessions[sessionId || `session_${Date.now()}`] = {
    sessionId: sessionId || `session_${Date.now()}`,
    amount,
    currency,
    status: 'CREATED', // наш внутренний статус
    raw: req.body,
    createdAt: new Date().toISOString()
  };

  res.status(200).json({
    ok: true,
    message: 'Mock payment session received and stored',
    storedSessionId: sessionId || `session_${Date.now()}`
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

  // Обновим статус сессии у нас в "БД" (если есть)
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

// Запуск сервера
app.listen(PORT, () => {
  console.log(`Shopify Payments Mock Server listening on port ${PORT}`);
});