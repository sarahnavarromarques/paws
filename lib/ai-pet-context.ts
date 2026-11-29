// Contexto del perro para las funciones de IA (solo en el servidor).
// Junta lo que PAWS ya sabe de él para que todas las pantallas de IA
// digan lo mismo:
//   1) Las respuestas de su cuestionario inicial (qué le motiva, miedos, energía…).
//   2) El orden de entrenamiento recomendado que ya está guardado.
// Si algo falla o no hay datos, devuelve un texto vacío y la IA funciona igual.

import type { getAiUser } from "@/lib/ai-usage";
import {
  describeAnswers,
  sanitizeAnswers,
  toQuestionnaireLocale,
} from "@/lib/pet-questionnaire";
import { parseStoredOrder, resolveNextSkillId } from "@/lib/training-order";

type Supabase = NonNullable<Awaited<ReturnType<typeof getAiUser>>>["supabase"];

const TEXT = {
  es: {
    questionnaireTitle:
      "Lo que sabemos de este perro por su cuestionario inicial (úsalo para personalizar tu respuesta: lo que le motiva, sus miedos, su energía, cómo se lleva con perros y personas…):",
    questionnaireNote:
      "Si algo del cuestionario no encaja con los entrenamientos registrados, da más peso a los entrenamientos, que son más recientes.",
    orderTitle:
      "Orden de entrenamiento que PAWS ya ha recomendado para este perro (de lo primero a lo último):",
    nextSkill: "Siguiente habilidad recomendada:",
    orderRule:
      "Mantén la coherencia con este orden: no recomiendes empezar por otra habilidad distinta. Si por los datos crees de verdad que conviene cambiarlo, dilo claramente y explica por qué.",
  },
  en: {
    questionnaireTitle:
      "What we know about this dog from its initial questionnaire (use it to personalise your answer: what motivates it, its fears, its energy, how it gets on with dogs and people…):",
    questionnaireNote:
      "If anything in the questionnaire doesn't match the logged trainings, give more weight to the trainings, which are more recent.",
    orderTitle:
      "Training order PAWS has already recommended for this dog (first to last):",
    nextSkill: "Next recommended skill:",
    orderRule:
      "Stay consistent with this order: don't recommend starting with a different skill. If the data really suggests changing it, say so clearly and explain why.",
  },
};

async function questionnaireBlock(
  supabase: Supabase,
  petId: number,
  locale: "es" | "en"
): Promise<string> {
  const { data } = await supabase
    .from("pet_questionnaires")
    .select("answers")
    .eq("pet_id", petId)
    .maybeSingle();

  const answers = data ? sanitizeAnswers(data.answers) : null;
  if (!answers) return "";

  const text = TEXT[locale];
  return `${text.questionnaireTitle}\n${describeAnswers(
    answers,
    toQuestionnaireLocale(locale)
  )}\n${text.questionnaireNote}`;
}

async function orderBlock(
  supabase: Supabase,
  petId: number,
  locale: "es" | "en"
): Promise<string> {
  const { data: orderRow } = await supabase
    .from("training_order_recommendations")
    .select("data")
    .eq("pet_id", petId)
    .maybeSingle();

  const order = orderRow ? parseStoredOrder(orderRow.data) : null;
  if (!order || order.groups.length === 0) return "";

  // Grupos y habilidades tal como están ahora (pueden haber cambiado desde el orden)
  const { data: groupRows } = await supabase
    .from("skill_groups")
    .select("id, name")
    .eq("pet_id", petId);

  const groups = groupRows ?? [];
  if (groups.length === 0) return "";

  const { data: itemRows } = await supabase
    .from("skill_group_items")
    .select("group_id, skill_id")
    .in(
      "group_id",
      groups.map((group) => group.id)
    );

  const items = itemRows ?? [];
  const skillIds = Array.from(new Set(items.map((item) => item.skill_id)));

  const { data: skillRows } =
    skillIds.length > 0
      ? await supabase.from("skills").select("id, name, name_en").in("id", skillIds)
      : { data: [] };

  const { data: petSkillRows } = await supabase
    .from("pet_skills")
    .select("skill_id, auto_progress")
    .eq("pet_id", petId);

  const groupNames = new Map(groups.map((group) => [group.id, group.name]));
  const skillNames = new Map(
    (skillRows ?? []).map((skill) => [
      skill.id,
      locale === "en" && skill.name_en ? skill.name_en : skill.name,
    ])
  );
  const progressById = new Map(
    (petSkillRows ?? []).map((row) => [row.skill_id, row.auto_progress ?? 0])
  );
  const currentSkills = new Map<number, Set<number>>();
  for (const item of items) {
    const set = currentSkills.get(item.group_id) ?? new Set<number>();
    set.add(item.skill_id);
    currentSkills.set(item.group_id, set);
  }

  const lines: string[] = [];
  let position = 1;

  for (const orderGroup of order.groups) {
    const name = groupNames.get(orderGroup.groupId);
    const skillSet = currentSkills.get(orderGroup.groupId);
    if (!name || !skillSet) continue;

    const skillTexts = orderGroup.skills
      .filter((skill) => skillSet.has(skill.skillId))
      .map((skill) => {
        const skillName = skillNames.get(skill.skillId) ?? `#${skill.skillId}`;
        return `${skillName} (${progressById.get(skill.skillId) ?? 0}%)`;
      });

    if (skillTexts.length === 0) continue;

    lines.push(`${position}. ${name}: ${skillTexts.join(", ")}`);
    position++;
  }

  if (lines.length === 0) return "";

  const nextSkillId = resolveNextSkillId(
    order,
    Array.from(currentSkills.entries()).map(([groupId, set]) => ({
      groupId,
      skillIds: Array.from(set),
    })),
    progressById
  );

  const text = TEXT[locale];
  const nextName = nextSkillId !== null ? skillNames.get(nextSkillId) : undefined;

  return [
    text.orderTitle,
    ...lines,
    ...(nextName ? [`${text.nextSkill} ${nextName}`] : []),
    text.orderRule,
  ].join("\n");
}

// Texto listo para añadir a la instrucción de la IA ("" si no hay nada)
export async function loadPetAiContext(
  supabase: Supabase,
  petId: number,
  locale: string
): Promise<string> {
  const lang: "es" | "en" = locale === "en" ? "en" : "es";

  const blocks = await Promise.all([
    questionnaireBlock(supabase, petId, lang).catch((error) => {
      console.error("[ai-pet-context] Error leyendo el cuestionario:", error);
      return "";
    }),
    orderBlock(supabase, petId, lang).catch((error) => {
      console.error("[ai-pet-context] Error leyendo el orden:", error);
      return "";
    }),
  ]);

  return blocks.filter((block) => block !== "").join("\n\n");
}