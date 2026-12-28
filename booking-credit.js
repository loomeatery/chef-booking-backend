import { randomUUID } from 'node:crypto';

export const creditSchema = `
  CREATE TABLE IF NOT EXISTS booking_gift_credit (
    booking_id bigint PRIMARY KEY,
    card_id bigint NOT NULL REFERENCES gift_cards(id),
    session_id text UNIQUE NOT NULL,
    cancel_token uuid UNIQUE NOT NULL,
    credit integer NOT NULL CHECK (credit > 0),
    due integer NOT NULL CHECK (due >= 0),
    remaining integer NOT NULL CHECK (remaining >= 0),
    expires_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('held','spent','released')),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`;

export function creditTotals(amount, subtotal, deposit) {
  if (![amount,subtotal,deposit].every(n => Number.isSafeInteger(n) && n > 0) || deposit > subtotal)
    throw new Error('Invalid booking totals');
  let credit = Math.min(amount, subtotal);
  // Stripe cannot collect a positive USD charge below 50 cents.
  if (credit < deposit && deposit-credit < 50) credit = deposit-50;
  return { credit, due: Math.max(0,deposit-credit),
    remaining: subtotal-Math.max(deposit,credit), unused: amount-credit };
}

async function transaction(pool, run) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally { db.release(); }
}

export class CreditError extends Error {}
const unavailable = 'This gift card is unavailable or in use. Check the code or contact us.';
async function findCard(db, code, lock=false) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!/^CHRIS-GIFT-[A-F0-9]{12}$/.test(normalized)) throw new CreditError(unavailable);
  const {rows} = await db.query(`SELECT id, amount_cents FROM gift_cards
    WHERE code=$1 AND status='active' AND amount_cents>0
    AND (deliver_on IS NULL OR deliver_on <= (now() AT TIME ZONE 'America/New_York')::date)
    ${lock ? 'FOR UPDATE' : ''}`, [normalized]);
  if (!rows.length) throw new CreditError(unavailable);
  return rows[0];
}

export function installCreditRoutes(app, pool, stripe, limiter) {
  app.get('/api/booking-credit', async (req,res) => {
    res.set('Cache-Control','no-store');
    try {
      await pool.query('SELECT booking_id FROM booking_gift_credit LIMIT 0');
      res.json({version:1});
    } catch { res.sendStatus(503); }
  });
  app.post('/api/booking-credit/preview', limiter, async (req,res) => {
    res.set('Cache-Control','no-store');
    try {
      const {code,subtotal,deposit} = req.body || {};
      const card = await findCard(pool,code);
      res.json(creditTotals(card.amount_cents,subtotal,deposit));
    } catch { res.status(400).json({error:unavailable}); }
  });
  app.post('/api/booking-credit/cancel', limiter, async(req,res) => {
    try {
      const token = String(req.body?.token || '');
      if (!/^[0-9a-f-]{36}$/.test(token)) return res.sendStatus(400);
      const {rows} = await pool.query("SELECT session_id FROM booking_gift_credit WHERE cancel_token=$1 AND state='held'",[token]);
      if (rows.length) {
        const session = await stripe.checkout.sessions.expire(rows[0].session_id);
        await releaseCredit(pool,session);
      }
      res.sendStatus(204);
    } catch { res.sendStatus(409); }
  });
}

const usd = n => '$'+(n/100).toFixed(2);
export async function startCredit(pool,stripe,options,body,bookingId,subtotal,deposit) {
  return transaction(pool,async db=>{
    const card = await findCard(db,body.giftCode,true);
    const {credit,due,remaining,unused} = creditTotals(card.amount_cents,subtotal,deposit);
    if (!credit || credit !== body.giftCredit || due !== body.giftDue || remaining !== body.giftRemaining)
      throw new CreditError('Your quote changed. Please apply the gift card again.');
    const token = randomUUID();
    const price = options.line_items[0].price_data;
    price.unit_amount = due;
    price.product_data.description = 'Gift card applied: '+usd(credit)+' · Remaining pre-tax balance: '+usd(remaining);
    options.allow_promotion_codes = false;
    options.payment_method_types = ['card'];
    options.expires_at = Math.floor(Date.now()/1000)+1860;
    options.cancel_url += '-gift='+token;
    options.custom_text.submit.message = 'Gift card credit: '+usd(credit)+'. Due today: '+usd(due)+'. Remaining before tax and extras: '+usd(remaining)+'. Gift card left: '+usd(unused)+'.';
    Object.assign(options.metadata,{gift_credit_cents:String(credit),balance_cents:String(remaining),stripe_due_cents:String(due)});
    if (!due) delete options.payment_intent_data;
    // No Checkout URL leaves the server until the hold is committed.
    const session = await stripe.checkout.sessions.create(options,{timeout:15000,maxNetworkRetries:0,idempotencyKey:'gift-booking-'+bookingId});
    if (!session.url || session.amount_total !== due || session.currency !== 'usd') throw new Error('Unexpected checkout total');
    await db.query("UPDATE gift_cards SET status='reserved' WHERE id=$1",[card.id]);
    await db.query(`INSERT INTO booking_gift_credit
      (booking_id,card_id,session_id,cancel_token,credit,due,remaining,expires_at,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),'held')`,
      [bookingId,card.id,session.id,token,credit,due,remaining,session.expires_at]);
    return session;
  });
}

export async function releaseCredit(pool,session) {
  if (session.status !== 'expired') return;
  await transaction(pool,async db=>{
    const {rows} = await db.query(`UPDATE booking_gift_credit SET state='released',updated_at=now()
      WHERE session_id=$1 AND state='held' RETURNING card_id,booking_id`,[session.id]);
    if (!rows.length) return;
    await db.query("UPDATE gift_cards SET status='active' WHERE id=$1 AND status='reserved'",[rows[0].card_id]);
    await db.query("UPDATE bookings SET status='canceled' WHERE id=$1 AND status='pending'",[rows[0].booking_id]);
  });
}

// Also recover abandoned holds if Stripe is only sending completion events.
export async function sweepCredit(pool,stripe) {
  const {rows} = await pool.query("SELECT session_id FROM booking_gift_credit WHERE state='held' AND expires_at<=now() ORDER BY expires_at LIMIT 25");
  for (const row of rows) {
    try { await releaseCredit(pool,await stripe.checkout.sessions.retrieve(row.session_id)); }
    catch { console.warn('Gift hold verification deferred'); }
  }
}

export async function settleCredit(pool,session) {
  return transaction(pool,async db=>{
    const {rows:[h]} = await db.query('SELECT * FROM booking_gift_credit WHERE session_id=$1 FOR UPDATE',[session.id]);
    if (!h || String(h.booking_id)!==session.metadata.booking_id || session.currency!=='usd' ||
        session.status!=='complete' || session.amount_total!==h.due ||
        !((session.payment_status==='paid') || (!h.due && session.payment_status==='no_payment_required')))
      throw new Error('Gift checkout could not be verified');
    if (h.state==='spent') return null;
    if (h.state!=='held') throw new Error('Gift hold unavailable');
    const card = await db.query(`UPDATE gift_cards SET amount_cents=amount_cents-$2,
        status=CASE WHEN amount_cents=$2 THEN 'redeemed' ELSE 'active' END
        WHERE id=$1 AND status='reserved' AND amount_cents >= $2 RETURNING amount_cents`,[h.card_id,h.credit]);
    const booking = await db.query(`UPDATE bookings SET status='confirmed',stripe_session_id=$2,balance_cents=$3
        WHERE id=$1 AND status='pending' AND subtotal_cents=$4 RETURNING id`,
        [h.booking_id,session.id,h.remaining,h.credit+h.due+h.remaining]);
    if (!card.rows.length || !booking.rows.length) throw new Error('Gift settlement conflict');
    await db.query("UPDATE booking_gift_credit SET state='spent', updated_at=now() WHERE session_id=$1",[session.id]);
    return 'Gift card applied: '+usd(h.credit)+' · Paid via Stripe: '+usd(h.due)+' · Remaining before tax and extras: '+usd(h.remaining)+' · Gift card left: '+usd(card.rows[0].amount_cents);
  });
}
