import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";
import {
  ACTIVE_SUBSCRIPTION_STATUSES,
  CLINIC_TRIAL_DAYS,
  asObject,
  getFounderCouponId,
  getOwnerPriceId,
  getProPriceId,
  getStripe,
  type BillingPlan,
} from "@/lib/stripe";

// Abre la página de pago de Stripe para suscribirse.
// Cuerpo opcional: { plan: "pro" | "owner" } (sin cuerpo = PAWS PRO).
// Devuelve { url } y el navegador va a esa dirección.

type Stripe = NonNullable<ReturnType<typeof getStripe>>;
type CheckoutParams = NonNullable<
  Parameters<Stripe["checkout"]["sessions"]["create"]>[0]
>;

// Plan que se quiere contratar (PRO si no se indica)
async function readPlan(request: Request): Promise<BillingPlan> {
  try {
    const body: unknown = await request.json();
    return asObject(body)?.plan === "owner" ? "owner" : "pro";
  } catch {
    return "pro";
  }
}

export async function POST(request: Request) {
  const plan = await readPlan(request);
  const stripe = getStripe();
  const priceId = plan === "owner" ? getOwnerPriceId() : getProPriceId();

  if (!stripe || !priceId) {
    console.error(
      `[stripe/checkout] Faltan STRIPE_SECRET_KEY o ${
        plan === "owner" ? "STRIPE_PRICE_OWNER" : "STRIPE_PRICE_PRO"
      }`
    );
    return NextResponse.json({ error: "not_configured" }, { status: 500 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "not_logged_in" }, { status: 401 });
  }

  // ¿Ya tiene una suscripción en vigor? Entonces no se cobra otra
  const { data: current } = await supabase
    .from("billing_subscriptions")
    .select("status, stripe_customer_id, plan")
    .eq("user_id", user.id)
    .maybeSingle();

  if (current && ACTIVE_SUBSCRIPTION_STATUSES.includes(current.status)) {
    const error =
      plan === "pro" && current.plan === "pro" ? "already_pro" : "already_subscribed";
    return NextResponse.json({ error }, { status: 409 });
  }

  // Idioma de la página de pago
  const { data: profile } = await supabase
    .from("profiles")
    .select("language")
    .eq("id", user.id)
    .maybeSingle();
  const locale = profile?.language === "en" ? "en" : "es";

  const origin = new URL(request.url).origin;
  const returnPath = plan === "owner" ? "/plus" : "/pro";

  // PAWS Plus: si viene de una clínica y nunca ha estado suscrito,
  // tiene el primer mes gratis
  let clinicId: string | null = null;
  if (plan === "owner") {
    const { data: referral } = await supabase
      .from("clinic_referrals")
      .select("clinic_id")
      .eq("user_id", user.id)
      .maybeSingle();
    clinicId = referral?.clinic_id ?? null;
  }
  const withClinicTrial = plan === "owner" && clinicId !== null && !current;

  const metadata: Record<string, string> = {
    user_id: user.id,
    plan,
    ...(clinicId ? { clinic_id: clinicId } : {}),
  };

  const baseParams: CheckoutParams = {
    mode: "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    // Stripe actúa como vendedor: cobra y declara los impuestos por nosotros
    managed_payments: { enabled: true },
    client_reference_id: user.id,
    metadata,
    subscription_data: {
      metadata,
      ...(withClinicTrial ? { trial_period_days: CLINIC_TRIAL_DAYS } : {}),
    },
    locale,
    success_url: `${origin}${returnPath}?status=success`,
    cancel_url: `${origin}${returnPath}`,
    ...(current?.stripe_customer_id
      ? { customer: current.stripe_customer_id }
      : user.email
      ? { customer_email: user.email }
      : {}),
  };

  // Fundadores (50% para siempre): solo en PAWS PRO
  let founderCoupon: string | null = null;

  if (plan === "pro") {
    const { data: founderInvite } = await supabase
      .from("founder_invites")
      .select("token")
      .eq("redeemed_by", user.id)
      .maybeSingle();

    if (founderInvite) {
      founderCoupon = getFounderCouponId();
      if (!founderCoupon) {
        console.error("[stripe/checkout] Falta STRIPE_FOUNDER_COUPON para un fundador");
        return NextResponse.json({ error: "not_configured" }, { status: 500 });
      }
    }
  }

  try {
    const session = await stripe.checkout.sessions.create(
      founderCoupon
        ? { ...baseParams, discounts: [{ coupon: founderCoupon }] }
        : baseParams
    );
    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error("[stripe/checkout] Error creando el pago:", error);
    return NextResponse.json({ error: "stripe_error" }, { status: 500 });
  }
}