import { NextResponse } from "next/server";

import {
  asArray,
  asNumber,
  asObject,
  asString,
  createAdminClient,
  getStripe,
  huesitosExpiryFrom,
  idOf,
  monthlyHuesitosForPlan,
  planFromPriceId,
} from "@/lib/stripe";
import {
  CUSTOM_PACK_ID,
  findHuesitoPack,
  isValidCustomAmount,
} from "@/lib/huesito-packs";

// Avisos que Stripe envía a PAWS cuando alguien paga, renueva o cancela.
// Aquí se guarda el estado de la suscripción (PRO o Plus), se dan los
// huesitos del mes y se quitan los huesitos de una compra si se devuelve el dinero.

type AdminClient = NonNullable<ReturnType<typeof createAdminClient>>;
type Stripe = NonNullable<ReturnType<typeof getStripe>>;

// Datos de la suscripción que guardamos en billing_subscriptions
type SubscriptionInfo = {
  id: string;
  customerId: string | null;
  status: string;
  priceId: string | null;
  periodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  userId: string | null;
};

function readSubscription(value: unknown): SubscriptionInfo | null {
  const sub = asObject(value);
  const id = asString(sub?.id);
  if (!sub || !id) return null;

  // El precio y el fin del periodo están en la primera línea de la suscripción
  const firstItem = asObject(asArray(asObject(sub.items)?.data)[0]);

  const periodEnd =
    asNumber(firstItem?.current_period_end) ?? asNumber(sub.current_period_end);

  // Stripe marca una cancelación programada de dos formas:
  // - cancel_at_period_end = true
  // - cancel_at = fecha en la que terminará (es lo que usa el portal de clientes)
  const cancelAt = asNumber(sub.cancel_at);
  const cancelScheduled = sub.cancel_at_period_end === true || cancelAt !== null;

  return {
    id,
    customerId: idOf(sub.customer),
    status: asString(sub.status) ?? "incomplete",
    priceId: idOf(firstItem?.price),
    // Si está cancelada, guardamos el día en que deja de estar en vigor
    periodEnd:
      cancelAt !== null && periodEnd !== null
        ? Math.min(cancelAt, periodEnd)
        : cancelAt ?? periodEnd,
    cancelAtPeriodEnd: cancelScheduled,
    userId: asString(asObject(sub.metadata)?.user_id),
  };
}

// Busca a qué usuario de PAWS pertenece una suscripción
async function findUserId(
  admin: AdminClient,
  info: { userId: string | null; subscriptionId: string | null; customerId: string | null }
): Promise<string | null> {
  if (info.userId) return info.userId;

  if (info.subscriptionId) {
    const { data } = await admin
      .from("billing_subscriptions")
      .select("user_id")
      .eq("stripe_subscription_id", info.subscriptionId)
      .maybeSingle();
    if (data) return data.user_id;
  }

  if (info.customerId) {
    const { data } = await admin
      .from("billing_subscriptions")
      .select("user_id")
      .eq("stripe_customer_id", info.customerId)
      .maybeSingle();
    if (data) return data.user_id;
  }

  return null;
}

// Guarda el estado actual de la suscripción en Supabase
async function saveSubscription(
  admin: AdminClient,
  userId: string,
  sub: SubscriptionInfo,
  isFounder?: boolean
) {
  const { error } = await admin.from("billing_subscriptions").upsert(
    {
      user_id: userId,
      stripe_customer_id: sub.customerId,
      stripe_subscription_id: sub.id,
      status: sub.status,
      price_id: sub.priceId,
      plan: planFromPriceId(sub.priceId),
      current_period_end: sub.periodEnd
        ? new Date(sub.periodEnd * 1000).toISOString()
        : null,
      cancel_at_period_end: sub.cancelAtPeriodEnd,
      updated_at: new Date().toISOString(),
      ...(isFounder !== undefined ? { is_founder: isFounder } : {}),
    },
    { onConflict: "user_id" }
  );

  if (error) throw error;
}

// Pide a Stripe la suscripción completa, la guarda y la devuelve
// (null si no se ha podido leer o no tiene usuario de PAWS)
async function syncSubscription(
  stripe: Stripe,
  admin: AdminClient,
  subscriptionId: string,
  fallbackUserId: string | null,
  isFounder?: boolean
): Promise<SubscriptionInfo | null> {
  const sub = readSubscription(await stripe.subscriptions.retrieve(subscriptionId));
  if (!sub) return null;

  const userId = await findUserId(admin, {
    userId: sub.userId ?? fallbackUserId,
    subscriptionId: sub.id,
    customerId: sub.customerId,
  });

  if (!userId) {
    console.warn("[stripe/webhook] Suscripción sin usuario de PAWS:", sub.id);
    return null;
  }

  await saveSubscription(admin, userId, sub, isFounder);
  return sub;
}

// Cuántos huesitos se han comprado: el pack o la cantidad personalizada
// (los datos los pone PAWS al crear el pago, el usuario no puede cambiarlos)
function purchasedHuesitos(metadata: Record<string, unknown> | null): number | null {
  const pack = findHuesitoPack(metadata?.pack);
  if (pack) return pack.huesitos;

  if (asString(metadata?.pack) === CUSTOM_PACK_ID) {
    const amount = Number(asString(metadata?.huesitos));
    return isValidCustomAmount(amount) ? amount : null;
  }

  return null;
}

// Compra de huesitos: se suman cuando el pago está cobrado
async function handleHuesitoPurchase(admin: AdminClient, session: Record<string, unknown>) {
  if (asString(session.payment_status) !== "paid") return;

  const metadata = asObject(session.metadata);
  const amount = purchasedHuesitos(metadata);
  const userId = asString(session.client_reference_id) ?? asString(metadata?.user_id);
  const sessionId = asString(session.id);

  if (amount === null || !userId || !sessionId) {
    console.warn("[stripe/webhook] Compra de huesitos incompleta:", sessionId);
    return;
  }

  const { error } = await admin.rpc("grant_purchased_huesitos", {
    p_user_id: userId,
    p_amount: amount,
    p_reference: sessionId,
  });

  if (error) throw error;
}

// Quita los huesitos de una compra cuyo dinero se ha devuelto.
// refundedShare: parte devuelta del pago (1 = todo, 0.5 = la mitad...).
// Si el usuario ya los ha gastado, su saldo se queda en 0.
async function revokeHuesitoPurchase(
  stripe: Stripe,
  admin: AdminClient,
  paymentIntentId: string,
  refundedShare: number
) {
  // La compra de huesitos que se pagó con este cobro
  const sessions = await stripe.checkout.sessions.list({
    payment_intent: paymentIntentId,
    limit: 1,
  });
  const session = asObject(sessions.data[0]);
  if (!session) return;

  const metadata = asObject(session.metadata);
  if (asString(metadata?.kind) !== "huesitos") return;

  const purchased = purchasedHuesitos(metadata);
  const userId = asString(session.client_reference_id) ?? asString(metadata?.user_id);
  const sessionId = asString(session.id);

  if (purchased === null || !userId || !sessionId) {
    console.warn("[stripe/webhook] Devolución de huesitos incompleta:", paymentIntentId);
    return;
  }

  const share = Math.min(1, Math.max(0, refundedShare));
  // Devolución completa: todos. Parcial: la parte proporcional (redondeando a favor del usuario)
  const totalToRevoke = share >= 1 ? purchased : Math.floor(purchased * share);
  if (totalToRevoke <= 0) return;

  const { error } = await admin.rpc("revoke_purchased_huesitos", {
    p_user_id: userId,
    p_purchase_reference: sessionId,
    p_total_to_revoke: totalToRevoke,
  });

  if (error) throw error;
}

// 4) Se ha devuelto todo o parte de un cobro (lo haces tú desde Stripe)
async function handleChargeRefunded(stripe: Stripe, admin: AdminClient, object: unknown) {
  const charge = asObject(object);
  const paymentIntentId = idOf(charge?.payment_intent);
  const amount = asNumber(charge?.amount);
  const refunded = asNumber(charge?.amount_refunded);

  if (!paymentIntentId || !amount || refunded === null) return;

  await revokeHuesitoPurchase(stripe, admin, paymentIntentId, refunded / amount);
}

// 5) El usuario reclamó el cobro a su banco y la reclamación se ha perdido
async function handleDisputeClosed(stripe: Stripe, admin: AdminClient, object: unknown) {
  const dispute = asObject(object);
  if (asString(dispute?.status) !== "lost") return;

  const paymentIntentId = idOf(dispute?.payment_intent);
  if (!paymentIntentId) return;

  await revokeHuesitoPurchase(stripe, admin, paymentIntentId, 1);
}

// 1) Ha terminado el pago en la página de Stripe
async function handleCheckoutCompleted(stripe: Stripe, admin: AdminClient, object: unknown) {
  const session = asObject(object);
  if (!session) return;

  if (
    asString(session.mode) === "payment" &&
    asString(asObject(session.metadata)?.kind) === "huesitos"
  ) {
    await handleHuesitoPurchase(admin, session);
    return;
  }

  if (asString(session.mode) !== "subscription") return;

  const subscriptionId = idOf(session.subscription);
  if (!subscriptionId) return;

  const userId =
    asString(session.client_reference_id) ??
    asString(asObject(session.metadata)?.user_id);

  const discount = asNumber(asObject(session.total_details)?.amount_discount) ?? 0;

  await syncSubscription(stripe, admin, subscriptionId, userId, discount > 0);
}

// 2) Se ha cobrado una factura (primer mes, mes de prueba o renovación):
//    huesitos del mes según el plan
async function handleInvoicePaid(stripe: Stripe, admin: AdminClient, object: unknown) {
  const invoice = asObject(object);
  if (!invoice) return;

  const details = asObject(asObject(invoice.parent)?.subscription_details);
  const subscriptionId = idOf(details?.subscription) ?? idOf(invoice.subscription);
  if (!subscriptionId) return;

  const userId = await findUserId(admin, {
    userId: asString(asObject(details?.metadata)?.user_id),
    subscriptionId,
    customerId: idOf(invoice.customer),
  });

  if (!userId) {
    console.warn("[stripe/webhook] Factura sin usuario de PAWS:", asString(invoice.id));
    return;
  }

  // Primero guardamos la suscripción y después damos los huesitos
  const sub = await syncSubscription(stripe, admin, subscriptionId, userId);

  if (!sub) {
    console.warn("[stripe/webhook] No se pudo leer la suscripción:", subscriptionId);
    return;
  }

  const firstLine = asObject(asArray(asObject(invoice.lines)?.data)[0]);
  const periodEnd = asNumber(asObject(firstLine?.period)?.end);

  const { error } = await admin.rpc("grant_subscription_huesitos", {
    p_user_id: userId,
    p_amount: monthlyHuesitosForPlan(planFromPriceId(sub.priceId)),
    p_expires: huesitosExpiryFrom(periodEnd),
  });

  if (error) throw error;
}

// 3) La suscripción ha cambiado o se ha cancelado
async function handleSubscriptionChanged(admin: AdminClient, object: unknown) {
  const sub = readSubscription(object);
  if (!sub) return;

  const userId = await findUserId(admin, {
    userId: sub.userId,
    subscriptionId: sub.id,
    customerId: sub.customerId,
  });

  if (!userId) {
    console.warn("[stripe/webhook] Cambio de suscripción sin usuario:", sub.id);
    return;
  }

  await saveSubscription(admin, userId, sub);
}

export async function POST(request: Request) {
  const stripe = getStripe();
  const admin = createAdminClient();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripe || !admin || !webhookSecret) {
    console.error("[stripe/webhook] Faltan variables de entorno de Stripe o Supabase");
    return NextResponse.json({ error: "not_configured" }, { status: 500 });
  }

  // Comprobar que el aviso viene de verdad de Stripe
  const signature = request.headers.get("stripe-signature");
  const body = await request.text();

  let event: ReturnType<Stripe["webhooks"]["constructEvent"]>;
  try {
    if (!signature) throw new Error("Falta la firma");
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (error) {
    console.error("[stripe/webhook] Firma no válida:", error);
    return NextResponse.json({ error: "invalid_signature" }, { status: 400 });
  }

  // Si Stripe repite un aviso que ya procesamos, no hacemos nada
  const { error: insertError } = await admin
    .from("stripe_events")
    .insert({ id: event.id, type: event.type });

  if (insertError) {
    if (insertError.code === "23505") {
      return NextResponse.json({ received: true, duplicate: true });
    }
    console.error("[stripe/webhook] Error guardando el aviso:", insertError);
    return NextResponse.json({ error: "db_error" }, { status: 500 });
  }

  try {
    const object: unknown = event.data.object;

    switch (event.type) {
      case "checkout.session.completed":
      // Pagos que se confirman un rato después (algunos métodos de pago)
      case "checkout.session.async_payment_succeeded":
        await handleCheckoutCompleted(stripe, admin, object);
        break;
      case "invoice.paid":
        await handleInvoicePaid(stripe, admin, object);
        break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await handleSubscriptionChanged(admin, object);
        break;
      case "charge.refunded":
        await handleChargeRefunded(stripe, admin, object);
        break;
      case "charge.dispute.closed":
        await handleDisputeClosed(stripe, admin, object);
        break;
      default:
        break;
    }
  } catch (error) {
    console.error(`[stripe/webhook] Error procesando ${event.type}:`, error);
    // Lo borramos para que Stripe lo reintente y se procese bien
    await admin.from("stripe_events").delete().eq("id", event.id);
    return NextResponse.json({ error: "processing_error" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}