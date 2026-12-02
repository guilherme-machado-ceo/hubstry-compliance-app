import * as db from "./db.js";
import { scanUrl, type ScanResult } from "./scanner.js";

/**
 * Execucao da auditoria dentro da propria requisicao (ADR-0012).
 *
 * Prazo total de SCAN_DEADLINE_MS para a operacao inteira: busca da pagina,
 * analise e gravacao dos resultados. O timer NAO interrompe codigo sincrono
 * em execucao (a analise do JSDOM bloqueia o event loop); por isso, antes de
 * cada escrita, o prazo tambem e conferido pelo relogio, e nenhuma escrita
 * comeca depois dele, mesmo que o timer ainda nao tenha disparado. Isso
 * garante estado final consistente, nao corte rigido; o teto absoluto
 * continua sendo o maxDuration da funcao (api/trpc/[trpc].ts).
 *
 * Garantias:
 * - As transicoes finais (`completed`/`failed`) so valem a partir de
 *   `pending` (db.updateAuditIfPending): a primeira gravada prevalece e uma
 *   escrita atrasada nao sobrescreve o estado final.
 * - O resultado se baseia em estado CONFIRMADO: a
 *   propria transicao aplicada (linha afetada) ou, se nenhuma foi confirmada,
 *   a leitura do banco. Sem confirmacao, o resultado e `pending`: nao afirma
 *   conclusao nem falha e nao apaga achados. A cota nao e contada aqui:
 *   deriva das proprias auditorias (quota.ts).
 * - Auditoria que termina `failed` tem os achados parciais removidos (melhor
 *   esforco); a leitura so expoe achados de auditorias `completed`.
 * - O que escapar disso (funcao encerrada pela plataforma, banco indisponivel)
 *   vira `failed` em failStalePendingAudits na leitura seguinte.
 *
 * Orcamento: busca da pagina ate 10 s (safe-fetch.ts) dentro dos 20 s;
 * maxDuration 30 s deixa folga para autenticacao, criacao e partida a frio.
 */
export const SCAN_DEADLINE_MS = 20_000;

/** Auditoria `pending` mais antiga que isto nao tem mais execucao viva. */
export const STALE_PENDING_MS = 2 * 60_000;

export const TIMEOUT_MESSAGE =
  "A análise excedeu o tempo limite e foi interrompida. Tente novamente.";
export const STALE_MESSAGE =
  "A análise foi interrompida antes de terminar. Tente novamente.";

type ViolationType =
  | "dark_pattern"
  | "autoplay"
  | "infinite_scroll"
  | "ad_tracker"
  | "lootbox"
  | "missing_privacy_policy"
  | "data_collection"
  | "age_verification"
  | "other";

export interface AuditRunnerDeps {
  scanUrl: (url: string) => Promise<ScanResult>;
  createViolation: typeof db.createViolation;
  updateAuditIfPending: typeof db.updateAuditIfPending;
  deleteAuditViolations: typeof db.deleteAuditViolations;
  getAuditById: (auditId: number) => Promise<{ status: string } | undefined>;
}

const defaultDeps: AuditRunnerDeps = {
  scanUrl,
  createViolation: db.createViolation,
  updateAuditIfPending: db.updateAuditIfPending,
  deleteAuditViolations: db.deleteAuditViolations,
  getAuditById: db.getAuditById,
};

class AuditTimeoutError extends Error {
  constructor() {
    super(TIMEOUT_MESSAGE);
  }
}

/** `pending` = estado final nao confirmado. */
export type AuditOutcome = "completed" | "failed" | "pending";

interface Deadline {
  /** Lanca AuditTimeoutError se o prazo venceu (pelo timer ou pelo relogio). */
  ensureTime: () => void;
  /** Rejeita com AuditTimeoutError quando o timer dispara. */
  timeout: Promise<never>;
  cancel: () => void;
}

/**
 * Prazo da operacao. Depois dele, nenhuma escrita comeca. O relogio cobre o
 * caso em que codigo sincrono atrasou o disparo do timer.
 */
function createDeadline(deadlineMs: number): Deadline {
  const deadlineAt = Date.now() + deadlineMs;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new AuditTimeoutError());
    }, deadlineMs);
  });
  // Sem `await` (caso a operacao termine antes), a rejeicao nao fica solta.
  timeout.catch(() => {});

  return {
    ensureTime: () => {
      if (expired || Date.now() >= deadlineAt) {
        expired = true;
        throw new AuditTimeoutError();
      }
    },
    timeout,
    cancel: () => clearTimeout(timer),
  };
}

/**
 * Busca, grava os achados e aplica `completed`. Devolve se a transicao para
 * `completed` foi aplicada por esta execucao.
 */
async function scanAndPersist(
  auditId: number,
  url: string,
  deps: AuditRunnerDeps,
  ensureTime: () => void,
): Promise<boolean> {
  const result = await deps.scanUrl(url);
  for (const violation of result.violations) {
    ensureTime();
    await deps.createViolation(auditId, {
      type: violation.type as ViolationType,
      severity: violation.severity,
      title: violation.title,
      description: violation.description,
      recommendation: violation.recommendation,
      elementSelector: violation.elementSelector ?? null,
      lineNumber: null,
    });
  }
  ensureTime();
  return deps.updateAuditIfPending(auditId, {
    status: "completed",
    complianceScore: result.complianceScore,
    totalViolations: result.violations.length,
    criticalViolations: result.summary.critical,
    warningViolations: result.summary.warning,
    infoViolations: result.summary.info,
  });
}

/** Tenta gravar `failed`. Devolve se a transicao foi aplicada. */
async function recordFailure(
  auditId: number,
  error: unknown,
  deps: AuditRunnerDeps,
): Promise<boolean> {
  try {
    return await deps.updateAuditIfPending(auditId, {
      status: "failed",
      errorMessage: error instanceof Error ? error.message : "Erro desconhecido",
    });
  } catch (persistError) {
    // Sem banco nao ha como gravar `failed` agora; a leitura seguinte
    // aplica failStalePendingAudits.
    console.error(`[audit ${auditId}] falha ao registrar erro:`, persistError);
    return false;
  }
}

/**
 * Remove achados parciais de auditoria `failed` (melhor esforco). Uma
 * insercao ja em voo pode chegar depois desta limpeza; por isso a leitura so
 * expoe achados de `completed`.
 */
async function discardPartialFindings(auditId: number, deps: AuditRunnerDeps): Promise<void> {
  try {
    await deps.deleteAuditViolations(auditId);
  } catch (error) {
    console.error(`[audit ${auditId}] falha ao limpar achados parciais:`, error);
  }
}

export async function runAudit(
  params: { auditId: number; userId: number; url: string },
  deps: AuditRunnerDeps = defaultDeps,
  deadlineMs: number = SCAN_DEADLINE_MS,
): Promise<AuditOutcome> {
  const { auditId, url } = params;
  const deadline = createDeadline(deadlineMs);

  // A flag e atualizada pela propria tarefa, mesmo que ela termine depois do
  // prazo (ex.: `completed` aplicado enquanto `failed` ainda era gravado).
  let completedApplied = false;
  const work = scanAndPersist(auditId, url, deps, deadline.ensureTime).then(
    (applied) => {
      completedApplied = applied;
    },
  );
  // Se o prazo vencer primeiro, a rejeicao tardia de `work` nao fica solta.
  work.catch(() => {});

  let failedApplied = false;
  try {
    await Promise.race([work, deadline.timeout]);
  } catch (error) {
    failedApplied = await recordFailure(auditId, error, deps);
  } finally {
    deadline.cancel();
  }

  const outcome = await confirmOutcome(auditId, deps, completedApplied, failedApplied);

  // A cota nao e contada aqui: ela deriva das proprias auditorias
  // (quota.ts), entao nao ha passo de contagem que possa falhar.
  if (outcome === "failed") await discardPartialFindings(auditId, deps);
  return outcome;
}

/**
 * Estado final confirmado: a transicao aplicada por esta execucao ou, se
 * nenhuma foi confirmada, a leitura do banco. Sem confirmacao: `pending`.
 */
async function confirmOutcome(
  auditId: number,
  deps: AuditRunnerDeps,
  completedApplied: boolean,
  failedApplied: boolean,
): Promise<AuditOutcome> {
  if (completedApplied) return "completed";
  if (failedApplied) return "failed";
  try {
    const status = (await deps.getAuditById(auditId))?.status;
    if (status === "completed" || status === "failed") return status;
  } catch (error) {
    console.error(`[audit ${auditId}] falha ao ler o estado final:`, error);
  }
  return "pending";
}
