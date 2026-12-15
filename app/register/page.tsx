"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { createClient } from "@/lib/supabase/client";
import { getAuthErrorKey } from "@/lib/auth-errors";
import { safeNextPath } from "@/lib/homework";
import PasswordInput from "@/components/PasswordInput";

const supabase = createClient();

// Estado de la comprobación del código de clínica
type ClinicStatus = "idle" | "checking" | "valid" | "invalid" | "error";

// Los códigos se guardan en mayúsculas y sin espacios
function normalizeClinicCode(value: string): string {
  return value.toUpperCase().replace(/\s+/g, "");
}

export default function RegisterPage() {
  const router = useRouter();
  const t = useTranslations("Register");
  const tErrors = useTranslations("AuthErrors");
  const tLegal = useTranslations("Legal");
  const tClinics = useTranslations("Clinics");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // Aceptación de las condiciones y la política de privacidad
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  // Código de la clínica veterinaria que recomienda PAWS (opcional)
  const [clinicCode, setClinicCode] = useState("");
  const [clinicStatus, setClinicStatus] = useState<ClinicStatus>("idle");
  const [clinicName, setClinicName] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);

  // A dónde volver después (por ejemplo, a una invitación de un adiestrador)
  const [nextPath, setNextPath] = useState<string | null>(null);

  // Comprueba en Supabase si el código existe y está activo
  async function verifyClinicCode(code: string): Promise<ClinicStatus> {
    if (!code) {
      setClinicName(null);
      setClinicStatus("idle");
      return "idle";
    }

    setClinicStatus("checking");

    const { data, error } = await supabase.rpc("check_clinic_code", {
      p_code: code,
    });

    if (error) {
      setClinicName(null);
      setClinicStatus("error");
      return "error";
    }

    if (data) {
      setClinicName(data);
      setClinicStatus("valid");
      return "valid";
    }

    setClinicName(null);
    setClinicStatus("invalid");
    return "invalid";
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setNextPath(safeNextPath(params.get("next")));

    // Enlace o QR de una clínica: ?clinica=CODIGO (o ?clinic=CODIGO)
    const codeFromUrl = normalizeClinicCode(
      params.get("clinica") ?? params.get("clinic") ?? ""
    );

    if (codeFromUrl) {
      setClinicCode(codeFromUrl);
      void verifyClinicCode(codeFromUrl);
    }
  }, []);

  async function handleRegister(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();

    if (!email.trim() || !password) {
      alert(t("alertMissingFields"));
      return;
    }

    if (password.length < 6) {
      alert(t("alertPasswordTooShort"));
      return;
    }

    if (!acceptedTerms) {
      alert(tLegal("mustAccept"));
      return;
    }

    // Si hay código de clínica, tiene que ser válido antes de crear la cuenta
    const code = normalizeClinicCode(clinicCode);
    let status = clinicStatus;

    if (code && status !== "valid") {
      status = await verifyClinicCode(code);
    }

    if (code && status === "invalid") {
      alert(tClinics("alertInvalidCode"));
      return;
    }

    if (code && status === "error") {
      alert(tClinics("checkError"));
      return;
    }

    setLoading(true);

    const { error } = await supabase.auth.signUp({
      email: email.trim(),
      password,
      // El código viaja con el usuario y Supabase lo enlaza con su clínica
      options: code ? { data: { clinic_code: code } } : undefined,
    });

    setLoading(false);

    if (error) {
      alert(tErrors(getAuthErrorKey(error.message)));
      return;
    }

    router.replace(nextPath ?? "/dashboard");
    router.refresh();
  }

  // Mensaje bajo el campo del código según su estado
  function renderClinicMessage() {
    switch (clinicStatus) {
      case "checking":
        return (
          <p className="mb-6 text-xs text-slate-500">{tClinics("checking")}</p>
        );
      case "valid":
        return (
          <p className="mb-6 text-xs font-semibold text-green-600">
            {tClinics("valid", { clinic: clinicName ?? "" })}
          </p>
        );
      case "invalid":
        return (
          <p className="mb-6 text-xs text-red-600">{tClinics("invalid")}</p>
        );
      case "error":
        return (
          <p className="mb-6 text-xs text-red-600">{tClinics("checkError")}</p>
        );
      default:
        return (
          <p className="mb-6 text-xs text-slate-400">{tClinics("codeHint")}</p>
        );
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100">
      <form
        onSubmit={handleRegister}
        className="w-[420px] rounded-2xl bg-white p-10 shadow-xl"
      >
        <h1 className="mb-8 text-center text-3xl font-bold">
          {t("title")}
        </h1>

        <input
          type="email"
          autoComplete="email"
          className="mb-4 w-full rounded-lg border p-3"
          placeholder={t("emailPlaceholder")}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />

        <PasswordInput
          autoComplete="new-password"
          wrapperClassName="mb-2"
          className="w-full rounded-lg border p-3"
          placeholder={t("passwordPlaceholder")}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />

        <p className="mb-6 text-xs text-slate-400">
          {t("passwordHint")}
        </p>

        <label
          htmlFor="clinic-code"
          className="mb-2 block text-sm font-medium text-slate-700"
        >
          {tClinics("codeLabel")}
        </label>

        <input
          id="clinic-code"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          className="mb-2 w-full rounded-lg border p-3 uppercase"
          placeholder={tClinics("codePlaceholder")}
          value={clinicCode}
          onChange={(e) => {
            setClinicCode(normalizeClinicCode(e.target.value));
            setClinicName(null);
            setClinicStatus("idle");
          }}
          onBlur={() => {
            if (clinicCode) void verifyClinicCode(clinicCode);
          }}
        />

        {renderClinicMessage()}

        <label className="mb-6 flex items-start gap-3 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={acceptedTerms}
            onChange={(e) => setAcceptedTerms(e.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0"
          />
          <span>
            {tLegal.rich("accept", {
              terms: (chunks) => (
                <Link
                  href="/legal/condiciones"
                  target="_blank"
                  className="font-semibold text-blue-600 hover:underline"
                >
                  {chunks}
                </Link>
              ),
              privacy: (chunks) => (
                <Link
                  href="/legal/privacidad"
                  target="_blank"
                  className="font-semibold text-blue-600 hover:underline"
                >
                  {chunks}
                </Link>
              ),
            })}
          </span>
        </label>

        <button
          type="submit"
          disabled={loading || !acceptedTerms || clinicStatus === "checking"}
          className="w-full rounded-lg bg-green-600 py-3 text-white transition hover:bg-green-700 disabled:opacity-50"
        >
          {loading ? t("creating") : t("submit")}
        </button>

        <p className="mt-6 text-center text-sm text-slate-500">
          {t("haveAccount")}{" "}
          <Link
            href={nextPath ? `/login?next=${encodeURIComponent(nextPath)}` : "/login"}
            className="font-semibold text-blue-600 hover:underline"
          >
            {t("loginLink")}
          </Link>
        </p>
      </form>
    </main>
  );
}