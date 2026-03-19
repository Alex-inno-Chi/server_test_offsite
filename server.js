const express = require('express');
const morgan = require('morgan');
const cors = require('cors');

const PORT = process.env.PORT || 3000;


const PAYMENTS_API_VERSION = '2026-01';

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

const db = {
  paymentSessions: {}, 
  refunds: [],    
  captures: [],  
  voids: [],          
  rejects: []         
};


app.use(morgan('dev'));
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


app.get('/', (req, res) => {
  res.send('Shopify Payments Mock Server is running');
});

app.get('/debug/state', (req, res) => {
  res.json(db);
});






// JUST FOR TEST FOR MY CUSTOM BANK PAGE AFTER APPROVE
app.post('/bank/approve', async (req, res) => {
  const { sessionId, returnUrl } = req.body;


  if (!sessionId) {
    return res.status(400).send('sessionId is required');
  }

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

  try {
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
      return res.status(500).send('Error resolving payment session: ' + JSON.stringify(result.userErrors));
    }

    console.log('paymentSessionResolve OK:', result.paymentSession?.state);

  } catch (err) {
    console.error('Error calling paymentSessionResolve:', err);
    return res.status(500).send('Internal error while resolving payment session');
  }

  if (returnUrl) {
    return res.redirect(returnUrl);
  } else {
    return res.redirect(`/thank-you?sessionId=${encodeURIComponent(sessionId)}`);
  }
});


// JUST FOR TEST IN MY CUSTOM BANK PAGE AFTER REJECT 
app.post('/bank/reject', async (req, res) => {
  const { sessionId, returnUrl } = req.body;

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


  try {
    const reason = {
  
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
      return res.status(500).send('Error rejecting payment session: ' + JSON.stringify(result.userErrors));
    }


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











// THIS IS MAIN REQUIRED URL THAT PROVIDED IN SHOPIFY EXTENSION TOML FILE , THIS URL INVOKE AFTER CHEKCKOUT COPMLITION IF YOU SELECT CUSTOM PAYMENT METHOD
app.post('/payments/session', (req, res) => {
  console.log('=== [payment_session_url] /payments/session called ===');
  console.log('Body:', JSON.stringify(req.body, null, 2));

  const body = req.body;

  const sessionId =
    body.gid ||
    body.id ||
    body.session_id ||
    `session_${Date.now()}`;
    

  const amount = body.amount?.amount || body.amount || '0.00';
  const currency = body.amount?.currency || body.currency || 'USD';


  const returnUrlFromBody = body.cancel_url || body.cancelUrl || '';

  db.paymentSessions[sessionId] = {
    sessionId,
    amount,
    currency,
    status: 'CREATED',
    raw: body,
    createdAt: new Date().toISOString()
  };


  const appBaseUrl = process.env.APP_BASE_URL || 'https://unpeevishly-sniffiest-lacey.ngrok-free.dev'; // I USING NGROK TO PROVIDE TEST BANK URL NED CHANGE THIS LATER
  const bankUrl = new URL('/bank', appBaseUrl);
  bankUrl.searchParams.set('sessionId', sessionId);


  if (returnUrlFromBody) {
    bankUrl.searchParams.set('returnUrl', returnUrlFromBody);
  }

  res.status(200).json({
    redirect_url: bankUrl.toString() //  THIS IS MAIN REDIRECT URL THAT INVOKE IN CHECKOUT AFTER CHECKOUT COMPLITION
  });
});

// REFUND URL THAT PROVIDED IN SHOPIFY EXT TOML FILE
app.post('/payments/refund', (req, res) => {
  console.log('=== [refund_session_url] /payments/refund called ===');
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


// FOR TEST - NOT PLANNING TO USE IN PROD  - URL PROVIDED IN SHOPIFY APP EXTENSION TOML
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

// FOR TEST - NOT PLANNING TO USE IN PROD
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


// FOR TEST ONLY
app.post('/payments/reject', (req, res) => {
  console.log('=== [reject_mock] /payments/reject called ===');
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

// TEMP ENDPOINTS - JUST FOR TEST SERVER (NEED REPLACE STORING ALL DATA TO REAL DB)
app.post('/token', (req, res) => {
  const { token, ...rest } = req.body;
   console.log('=== token ===', token);
   PAYMENTS_ACCESS_TOKEN = token
  res.status(200).json({
    ok: true,
    message: 'token stored'
  });
});


// FAKE BANK ROUTE -- NEED FOR TESTING ONLY
app.get('/bank', (req, res) => {
  const { sessionId, returnUrl } = req.query;

  if (!sessionId) {
    return res.status(400).send('Missing required query parameter: sessionId');
  }

  const session = db.paymentSessions[sessionId];
  const amount = session?.amount || '100.00';
  const currency = session?.currency || 'USD';

  const fakeFullName = "Ivanov Ivan Ivanovich";
  const fakePhone = "+7 (9XX) XXX-XX-XX";

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
      <title>Loan Application — Bank</title>
      <link rel="preconnect" href="https://fonts.googleapis.com">
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap" rel="stylesheet">
      <style>
        :root {
          --primary: #1e40af;
          --primary-dark: #1e3a8a;
          --accent: #10b981;
          --danger: #ef4444;
          --bg: #f8fafc;
          --card-bg: #ffffff;
          --text: #0f172a;
          --text-secondary: #475569;
          --border: #e2e8f0;
          --radius: 16px;
          --shadow: 0 10px 30px rgba(0,0,0,0.06);
        }

        * { margin:0; padding:0; box-sizing:border-box; }

        body {
          font-family: 'Inter', system-ui, sans-serif;
          background: var(--bg);
          color: var(--text);
          line-height: 1.55;
          min-height: 100vh;
        }

        .header {
          background: white;
          border-bottom: 1px solid var(--border);
          padding: 16px 5%;
          position: sticky;
          top: 0;
          z-index: 100;
          box-shadow: 0 2px 10px rgba(0,0,0,0.04);
        }

        .header-inner {
          max-width: 1200px;
          margin: 0 auto;
          display: flex;
          justify-content: space-between;
          align-items: center;
        }

        .logo {
          font-size: 1.5rem;
          font-weight: 700;
          color: var(--primary);
        }

        .main {
          max-width: 1000px;
          margin: 40px auto;
          padding: 0 20px;
        }

        .card {
          background: var(--card-bg);
          border-radius: var(--radius);
          box-shadow: var(--shadow);
          overflow: hidden;
          border: 1px solid var(--border);
        }

        .card-header {
          background: linear-gradient(135deg, var(--primary) 0%, var(--primary-dark) 100%);
          color: white;
          padding: 32px 40px;
          text-align: center;
        }

        .card-header h1 {
          font-size: 2.1rem;
          font-weight: 600;
          margin-bottom: 8px;
        }

        .card-header p {
          font-size: 1.1rem;
          opacity: 0.95;
        }

        .card-body {
          padding: 40px;
        }

        .summary {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 24px 40px;
          margin-bottom: 40px;
          padding: 28px;
          background: #f1f5f9;
          border-radius: 12px;
        }

        .summary-item {
          display: flex;
          flex-direction: column;
        }

        .summary-item label {
          font-size: 0.95rem;
          color: var(--text-secondary);
          margin-bottom: 6px;
        }

        .summary-item .value {
          font-size: 1.4rem;
          font-weight: 600;
        }

        .warning {
          background: #fef3c7;
          color: #92400e;
          padding: 16px 20px;
          border-radius: 10px;
          margin: 24px 0;
          border-left: 4px solid #f59e0b;
          font-size: 0.98rem;
        }

        .actions {
          display: flex;
          gap: 20px;
          flex-wrap: wrap;
          justify-content: center;
          margin-top: 48px;
        }

        .btn {
          font-family: inherit;
          font-size: 1.15rem;
          font-weight: 600;
          padding: 18px 48px;
          border: none;
          border-radius: 12px;
          cursor: pointer;
          transition: all 0.25s ease;
          min-width: 260px;
        }

        .btn-approve {
          background: var(--accent);
          color: white;
        }

        .btn-approve:hover {
          background: #059669;
          transform: translateY(-2px);
          box-shadow: 0 8px 24px rgba(16,185,129,0.35);
        }

        .btn-reject {
          background: white;
          color: var(--danger);
          border: 2px solid var(--danger);
        }

        .btn-reject:hover {
          background: var(--danger);
          color: white;
        }

        .security {
          text-align: center;
          margin-top: 48px;
          color: var(--text-secondary);
          font-size: 0.92rem;
        }

        .security strong {
          color: var(--text);
        }

        @media (max-width: 768px) {
          .summary { grid-template-columns: 1fr; gap: 20px; }
          .card-body { padding: 28px; }
          .actions { flex-direction: column; }
        }
      </style>
    </head>
    <body>

      <header class="header">
        <div class="header-inner">
          <div class="logo">Bank</div>
          <div>Secure connection</div>
        </div>
      </header>

      <main class="main">
        <div class="card">
          <div class="card-header">
            <h1>Loan Application</h1>
            <p>Please review the details and make your decision</p>
          </div>

          <div class="card-body">
            <div class="summary">
              <div class="summary-item">
                <label>Application Number / Session ID</label>
                <div class="value">${sessionId}</div>
              </div>
              <div class="summary-item">
                <label>Loan Amount</label>
                <div class="value">${amount} ${currency}</div>
              </div>
              <div class="summary-item">
                <label>Borrower</label>
                <div class="value">${fakeFullName}</div>
              </div>
              <div class="summary-item">
                <label>Phone</label>
                <div class="value">${fakePhone}</div>
              </div>
            </div>

            ${
              returnUrl
                ? `
                  <p style="text-align:center; color:var(--text-secondary); margin:24px 0 8px;">
                    After completion you will be redirected back to the store:
                  </p>
                  <div style="text-align:center; font-size:0.95rem; word-break:break-all; color:var(--primary);">
                    ${returnUrl}
                  </div>
                `
                : `
                  <div class="warning">
                    <strong>Test mode:</strong> returnUrl parameter is not specified.<br>
                    After the action you will be redirected to /thank-you or /payment-failed
                  </div>
                `
            }

            <div class="actions">
              <form action="/bank/approve" method="POST">
                <input type="hidden" name="sessionId" value="${sessionId}" />
                <input type="hidden" name="returnUrl" value="${returnUrl || ''}" />
                <button type="submit" class="btn btn-approve">Approve loan and pay</button>
              </form>

              <form action="/bank/reject" method="POST">
                <input type="hidden" name="sessionId" value="${sessionId}" />
                <input type="hidden" name="returnUrl" value="${returnUrl || ''}" />
                <button type="submit" class="btn btn-reject">Decline</button>
              </form>
            </div>

            <div class="security">
              <strong>We guarantee security</strong><br>
              All data is protected with encryption. Compliant with PCI DSS standards.
            </div>
          </div>
        </div>
      </main>

    </body>
    </html>
  `);
});

app.listen(PORT, () => {
  console.log(`Shopify Payments Mock Server listening on port ${PORT}`);
});
