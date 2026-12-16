"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { createClient } from "@/lib/supabase/client";
import type { Database } from "@/lib/supabase/database.types";
import Pawsi from "@/components/Pawsi";
import PawsiLoading from "@/components/PawsiLoading";

const supabase = createClient();

// Estados de Stripe en los que la suscripción está en vigor
// (igual que ACTIVE_SUBSCRIPTION_STATUSES en lib/stripe.ts, que es solo de servidor)
const ACTIVE_STATUSES = ["active", "trialing", "past_due"];

// Tras pagar, Stripe avisa a PAWS en unos segundos: lo comprobamos varias veces
const SUCCESS_CHECKS = 10;
const SUCCESS_CHECK_INTERVAL_MS = 2000;

const FEATURE_KEYS = [
  "featureDogs",
  "featureHuesitos",
  "featureVideos",
  "featurePacks",
] as const;

type Subscription = Pick<
  Database["public"]["Tables"]["billing_subscriptions"]["Row"],
  "status" | "plan" | "current_period_end" | "cancel_at_period_end"
>;

// Clínica de la que viene el usuario (para el mes gratis)
type ClinicInfo = { name: string | null };

// Página de PAWS Plus (plan de dueños): precio, contratar y gestionar
export default function PlusPage() {
  const t = useTranslations("Plus");
  const locale = useLocale();

  const [loading, setLoading] = useState(true);
  const [loggedIn, setLoggedIn] = useState(true);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [clinic, setClinic] = useState<ClinicInfo | null>(null);
  const [justPaid, setJustPaid] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSubscription = useCallback(async (): Promise<Subscription | null> => {
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      setLoggedIn(false);
      return null;
    }

    const [{ data }, { data: referral }] = await Promise.all([
      supabase
        .from("billing_subscriptions")
        .select("status, plan, current_period_end, cancel_at_period_end")
        .eq("user_id", user.id)
        .maybeSingle(),
      supabase
        .from("clinic_referrals")
        .select("code_used")
        .eq("user_id", user.id)
        .maybeSingle(),
    ]);

    setSubscription(data);

    if (referral) {
      const { data: clinicName } = await supabase.rpc("check_clinic_code", {
        p_code: referral.code_used,
      });
      setClinic({ name: clinicName ?? null });
    } else {
      setClinic(null);
    }

    return data;
  }, []);

  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      const paid =
        new URLSearchParams(window.location.search).get("status") === "success";
      if (paid) setJustPaid(true);

      let current = await loadSubscription();
      if (!cancelled) setLoading(false);

      // Si acaba de pagar, esperamos a que llegue el aviso de Stripe
      for (
        let i = 0;
        paid && !cancelled && i < SUCCESS_CHECKS &&
        !(current && ACTIVE_STATUSES.includes(current.status));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, SUCCESS_CHECK_INTERVAL_MS));
        if (!cancelled) current = await loadSubscription();
      }
    };

    init();
    return () => {
      cancelled = true;
    };
  }, [loadSubscription]);

  const isActive = !!subscription && ACTIVE_STATUSES.includes(subscription.status);
  const isPlus = isActive && subscription?.plan === "owner";
  const isPro = isActive && subscription?.plan === "pro";

  // Mes gratis: viene de una clínica y nunca ha estado suscrito
  const clinicTrial = !!clinic && !subscription;

  // Ir a la página de pago o al portal de Stripe
  const goToStripe = async (endpoint: "checkout" | "portal") => {
    setRedirecting(true);
    setError(null);

    try {
      const response = await fetch(`/api/stripe/${endpoint}`, {
        method: "POST",
        ...(endpoint === "checkout"
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ plan: "owner" }),
            }
          : {}),
      });
      const result: unknown = await response.json().catch(() => null);
      const url =
        result && typeof result === "object" && "url" in result &&
        typeof result.url === "string"
          ? result.url
          : null;

      if (!response.ok || !url) {
        const code =
          result && typeof result === "object" && "error" in result
            ? String(result.error)
            : "";
        const alreadySubscribed = code === "already_subscribed" || code === "already_pro";
        setError(alreadySubscribed ? t("errorAlreadySubscribed") : t("errorGeneric"));
        setRedirecting(false);
        if (alreadySubscribed) await loadSubscription();
        return;
      }

      window.location.href = url;
    } catch {
      setError(t("errorGeneric"));
      setRedirecting(false);
    }
  };

  const formatDate = (value: string | null) =>
    value
      ? new Date(value).toLocaleDateString(locale, {
          day: "numeric",
          month: "long",
          year: "numeric",
        })
      : "";

  return (
    <main className="min-h-screen bg-slate-100 p-6 md:p-10">
      <div className="mx-auto max-w-3xl">
        {/* CABECERA (para volver se usa la flecha de la barra superior) */}
        <div className="mb-8">
          <h1 className="text-4xl font-extrabold text-blue-700 md:text-5xl">
            {t("title")}
          </h1>
          <p className="mt-3 text-lg text-slate-600">{t("subtitle")}</p>
        </div>

        {loading ? (
          <div className="rounded-2xl bg-white p-4 shadow">
            <PawsiLoading text={t("loading")} variant="card" />
          </div>
        ) : !loggedIn ? (
          <div className="flex flex-col items-center rounded-2xl bg-white p-10 text-center shadow">
            <p className="text-lg text-slate-700">{t("loginFirst")}</p>
            <Link
              href="/login?next=/plus"
              className="mt-5 rounded-xl bg-blue-600 px-6 py-3 font-semibold text-white transition hover:bg-blue-700"
            >
              {t("login")}
            </Link>
          </div>
        ) : isPro ? (
          /* YA TIENE PRO: incluye todo lo de Plus */
          <div className="flex flex-col items-center rounded-2xl bg-white p-8 text-center shadow">
            <div className="flex justify-center">
              <Pawsi pose="celebra" size={120} />
            </div>
            <h2 className="mt-4 text-2xl font-bold text-[#1e3a5f]">{t("proTitle")}</h2>
            <p className="mt-2 text-slate-600">{t("proText")}</p>
            <Link
              href="/pro"
              className="mt-6 rounded-xl bg-blue-600 px-6 py-3 font-semibold text-white transition hover:bg-blue-700"
            >
              {t("goToPro")}
            </Link>
          </div>
        ) : isPlus && subscription ? (
          /* YA TIENE PLUS */
          <div className="flex flex-col items-center rounded-2xl bg-white p-8 text-center shadow">
            <div className="flex justify-center">
              <Pawsi pose="celebra" size={130} />
            </div>
            <h2 className="mt-4 text-2xl font-bold text-[#1e3a5f]">
              {justPaid ? t("welcomeTitle") : t("activeTitle")}
            </h2>
            <p className="mt-2 text-slate-600">{t("activeText")}</p>

            {subscription.status === "past_due" && (
              <p className="mt-4 rounded-xl bg-red-50 px-4 py-3 font-semibold text-red-700">
                {t("pastDue")}
              </p>
            )}

            {subscription.current_period_end && (
              <p className="mt-4 text-sm text-slate-500">
                {subscription.cancel_at_period_end
                  ? t("endsOn", { date: formatDate(subscription.current_period_end) })
                  : subscription.status === "trialing"
                  ? t("trialUntil", { date: formatDate(subscription.current_period_end) })
                  : t("renewsOn", { date: formatDate(subscription.current_period_end) })}
              </p>
            )}

            <button
              type="button"
              onClick={() => goToStripe("portal")}
              disabled={redirecting}
              className="mt-6 rounded-xl bg-slate-700 px-6 py-3 font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              {redirecting ? t("redirecting") : t("manage")}
            </button>

            {error && <p className="mt-4 font-semibold text-red-600">{error}</p>}
          </div>
        ) : (
          /* TODAVÍA NO TIENE PLUS */
          <div className="rounded-2xl bg-white p-8 shadow">
            {justPaid && (
              <div className="mb-6 rounded-xl bg-blue-50 px-4 py-3 text-center font-semibold text-blue-800">
                {t("processing")}
              </div>
            )}

            <div className="flex flex-col items-center text-center">
              <div className="flex justify-center">
                <Pawsi pose="premio" size={120} />
              </div>

              {clinicTrial && (
                <span className="mt-4 rounded-full bg-green-100 px-4 py-1 text-sm font-semibold text-green-800">
                  {t("clinicTrial", { clinic: clinic?.name ?? t("clinicFallback") })}
                </span>
              )}

              <div className="mt-4 flex items-end justify-center gap-3">
                <span className="text-5xl font-extrabold text-[#1e3a5f]">
                  {t("price")}
                </span>
                <span className="pb-1 text-slate-500">{t("perMonth")}</span>
              </div>
              <p className="mt-2 text-sm text-slate-500">{t("taxIncluded")}</p>

              {clinicTrial && (
                <p className="mt-4 max-w-md rounded-xl bg-green-50 px-4 py-2 text-sm text-green-900">
                  {t("clinicTrialNote")}
                </p>
              )}
            </div>

            <ul className="mx-auto mt-8 max-w-md space-y-3">
              {FEATURE_KEYS.map((key) => (
                <li key={key} className="flex items-start gap-3 text-slate-700">
                  <span className="mt-0.5 text-lg">✅</span>
                  <span>{t(key)}</span>
                </li>
              ))}
            </ul>

            <div className="mt-8 flex flex-col items-center">
              <button
                type="button"
                onClick={() => goToStripe("checkout")}
                disabled={redirecting}
                className="w-full max-w-sm rounded-xl bg-blue-600 px-6 py-4 text-lg font-bold text-white transition hover:bg-blue-700 disabled:opacity-50"
              >
                {redirecting
                  ? t("redirecting")
                  : clinicTrial
                  ? t("startTrial")
                  : t("subscribe")}
              </button>
              <p className="mt-3 text-center text-sm text-slate-500">{t("cancelAnytime")}</p>
              {error && <p className="mt-4 font-semibold text-red-600">{error}</p>}
            </div>
          </div>
        )}

        {!loading && loggedIn && (isPlus || isPro) && (
          <p className="mt-6 text-center text-sm text-slate-500">
            <Link href="/huesitos" className="font-semibold text-blue-600 hover:underline">
              {t("seeHuesitos")}
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}