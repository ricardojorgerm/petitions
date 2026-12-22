// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/**
 * The developers page (/programadores): how to check this site, and the public endpoints signers' browsers and
 * auditors use. Its text lives here, not in the plain-language catalogs, and it links to the plain explanation.
 */
import type { LimitValues, SiteConfig, Translator } from "@petitions/core";
import { GROUP_CHECKPOINT_BATCHES } from "@petitions/core/constants";
import { html, type SafeHtml } from "@petitions/rendering";
import { language } from "./layout.ts";

type Localized = { "pt-PT": string; en: string };

interface PublicEndpoint {
  method: "GET" | "POST";
  path: string;
  kind: "read" | "write";
  description: Localized;
}

/** Every public endpoint. A test compares this list with the route table, so it cannot drift. */
export const PUBLIC_ENDPOINTS: readonly PublicEndpoint[] = [
  {
    method: "GET",
    path: "/:slug/partilhar/preview.png",
    kind: "read",
    description: {
      "pt-PT":
        "Imagem pública para partilhar. Só contém o título, resumo e contagens publicadas. Indisponível quando a petição está oculta ou removida.",
      en: "Public sharing image. Contains only the title, summary and published counts. Unavailable when the petition is hidden or removed.",
    },
  },
  {
    method: "POST",
    path: "/api/slugs/check",
    kind: "read",
    description: {
      "pt-PT":
        "Verifica a disponibilidade do endereço proposto, enviado como JSON {slug}. Sem cookies, reserva ou armazenamento do pedido.",
      en: "Checks a proposed address sent as JSON {slug}. No cookies, reservation or stored request.",
    },
  },
  {
    method: "GET",
    path: "/api/clock",
    kind: "read",
    description: {
      "pt-PT": "Última atualização pública concluída e intervalo, em minutos. Não inclui trabalho pendente.",
      en: "Last committed public update and interval in minutes. Contains no pending work.",
    },
  },
  {
    method: "GET",
    path: "/",
    kind: "read",
    description: {
      "pt-PT":
        "Explorar: `q`, `estado` (abertas, terminadas, todas), `ordem` (momento, recentes, recebidas, a-fechar, a-z), `pagina` (20 por página). HTML sem JavaScript.",
      en: "Explore: `q`, `estado` (abertas, terminadas, todas), `ordem` (momento, recentes, recebidas, a-fechar, a-z), `pagina` (20 per page). HTML without JavaScript.",
    },
  },
  {
    method: "GET",
    path: "/:slug/documento.json",
    kind: "read",
    description: {
      "pt-PT": "O documento assinado e o seu hash de versão, sem o endereço de contacto.",
      en: "The signed document and its version hash, with the contact address withheld.",
    },
  },
  {
    method: "GET",
    path: "/api/petitions/:id/document",
    kind: "read",
    description: {
      "pt-PT": "O mesmo documento, pelo id da petição.",
      en: "The same document, by petition id.",
    },
  },
  {
    method: "GET",
    path: "/api/transparency",
    kind: "read",
    description: {
      "pt-PT":
        "O registo de transparência encadeado por hash. A publicação de uma petição entra no mesmo passo em que é publicada; as outras entradas entram juntas quando o seu intervalo (`slotMinutes`) fecha, ordenadas pelo hash, nunca pela ordem de chegada. Páginas fixas de `logPageSize` entradas, `?page=0, 1, …`, até `next` ser null: uma página cheia nunca muda; só a última cresce.",
      en: "The hash-chained transparency log. A petition's publication goes in as it is published; the other entries go in together when their slot (`slotMinutes`) closes, sorted by hash, never in arrival order. Fixed pages of `logPageSize` entries, `?page=0, 1, …`, until `next` is null: a full page never changes; only the last grows.",
    },
  },
  {
    method: "GET",
    path: "/api/transparency/retired",
    kind: "read",
    description: {
      "pt-PT":
        "Um registo de transparência que o site deixou de continuar ao ser reposto de um arquivo (`?generation=1, 2, …`), tal como estava. A primeira entrada do registo atual (`recovered`) nomeia a última dele. Mesma paginação.",
      en: "A transparency log the site stopped extending when it was restored from an archive (`?generation=1, 2, …`), as it was. The current log's first entry (`recovered`) names its last. Same paging.",
    },
  },
  {
    method: "GET",
    path: "/api/petitions/:id/submissions-log",
    kind: "read",
    description: {
      "pt-PT":
        "O registo público de assinaturas recebidas (códigos de referência, com o dia). Cresce uma vez por intervalo, ordenado pelo código dentro de cada um; a assinatura da autora ou do autor abre-o. Mesma paginação.",
      en: "The public log of signatures received (reference codes, with the day). It grows once per slot, sorted by code within each; the author's signature opens it. Same paging.",
    },
  },
  {
    method: "GET",
    path: "/api/petitions/:id/retrievals",
    kind: "read",
    description: {
      "pt-PT": "Cada vez que o autor descarregou a lista, com as contagens.",
      en: "Each time the author downloaded the list, with counts.",
    },
  },
  {
    method: "GET",
    path: "/api/petitions/:id/changes",
    kind: "read",
    description: {
      "pt-PT": "O histórico de alterações da petição (fecho, prolongamento, revisão…).",
      en: "The petition's change history (closing, extension, review…).",
    },
  },
  {
    method: "GET",
    path: "/api/tickets/keys",
    kind: "read",
    description: {
      "pt-PT":
        "As chaves de cada época (RSA, RFC 9474), uma por finalidade: bilhetes, admissão, assinaturas sem conta e retiradas sem conta, com as janelas de emissão e de uso. O navegador confere-as com o registo de transparência.",
      en: "Each epoch's keys (RSA, RFC 9474), one per purpose: tickets, admission, signatures without an account and withdrawals without an account, with their issuing and redeeming windows. Browsers check them against the transparency log.",
    },
  },
  {
    method: "GET",
    path: "/api/groups/:groupId",
    kind: "read",
    description: {
      "pt-PT": `Os membros do grupo na raiz mais recente de um intervalo já fechado (de \`slotMinutes\`), com o número desse intervalo. \`?since=<lote>\` (múltiplo de ${GROUP_CHECKPOINT_BATCHES}) devolve só o que mudou desde esse ponto. Pode ser guardado até esse intervalo terminar.`,
      en: `The group's members at the newest root of a closed slot (of \`slotMinutes\`), with that slot's number. \`?since=<batch>\` (a multiple of ${GROUP_CHECKPOINT_BATCHES}) returns only what changed since that checkpoint. May be kept until that slot ends.`,
    },
  },
  {
    method: "GET",
    path: "/api/groups/:groupId/operations",
    kind: "read",
    description: {
      "pt-PT":
        "Cada alteração numerada ao grupo dos intervalos já fechados (membros acrescentados por ordem de chegada, raiz resultante e número do intervalo, nunca uma hora mais fina), por ordem, em páginas fixas de 200 números (`?page=`). Com as entradas `group-roots` do registo, qualquer pessoa refaz as raízes.",
      en: "Every numbered change to the group in closed slots (members added in arrival order, the resulting root and the slot number, never a finer time), in order, in fixed pages of 200 numbers (`?page=`). With the log's `group-roots` entries, anyone can replay the roots.",
    },
  },
  {
    method: "POST",
    path: "/api/tickets/allowance",
    kind: "write",
    description: {
      "pt-PT":
        "A dotação semanal de bilhetes de um dispositivo: `{ epochId, slot, proof, blinded[] }`, com uma prova de pertença ao grupo cujo âmbito é o do lugar do dispositivo nessa semana e cuja mensagem prende os bilhetes cegos. Sem sessão, conta nem petição; repetir exatamente dá as mesmas assinaturas.",
      en: "A device's weekly ticket allowance: `{ epochId, slot, proof, blinded[] }`, with a group membership proof whose scope is the device slot's for that week and whose message binds the blinded tickets. No session, account or petition; an exact repeat gets the same signatures.",
    },
  },
  {
    method: "POST",
    path: "/api/admissions",
    kind: "write",
    description: {
      "pt-PT":
        "Admissão no grupo com o token assinado às cegas no passo do email: `{ commitment, ticket: { epochId, salt, randomizer, signature } }`. A entrada vai para a geração mais recente do grupo. Sem sessão, conta nem petição; repetir dá a mesma resposta. Enquanto o intervalo não fecha, a resposta traz só a quem pede o que precisa para assinar já: `group: { groupId, from, added, batchNo, root }`.",
      en: "Admission to the group with the token blind-signed at the email step: `{ commitment, ticket: { epochId, salt, randomizer, signature } }`. The entry goes into the group's newest generation. No session, account or petition; repeating it gives the same answer. Until the slot closes, the answer gives the requester alone what it needs to sign at once: `group: { groupId, from, added, batchNo, root }`.",
    },
  },
  {
    method: "POST",
    path: "/api/admissions/upgrade",
    kind: "write",
    description: {
      "pt-PT":
        "Admissão no grupo logo depois de uma assinatura sem conta, sem segundo email: `{ capsule, epochId, admissionBlinded }`, onde `capsule` é a cápsula selada da caixa de correio que veio na ligação de confirmação. Conta como um email de admissão (quota da caixa de correio, parte do domínio e lugar do dia) e cada cápsula admite uma vez. Repetir exatamente dá a mesma assinatura cega, sem gastar outro lugar. Resposta: `{ admissionSignature }`.",
      en: "Admission to the group right after a signature without an account, with no second email: `{ capsule, epochId, admissionBlinded }`, where `capsule` is the sealed mailbox capsule from the confirmation link. It counts as an admission email (mailbox quota, domain share and a place of the day) and each capsule admits once. An exact repeat gets the same blind signature without spending another place. Answer: `{ admissionSignature }`.",
    },
  },
  {
    method: "POST",
    path: "/api/migrations",
    kind: "write",
    description: {
      "pt-PT":
        "Durante uma renovação do grupo, um dispositivo passa a sua identidade para a geração nova: `{ groupId, commitment, migration: { publicKey, signature } }`, assinado (EdDSA-Poseidon) pela própria identidade sobre o compromisso e o grupo. O mesmo compromisso entra no grupo novo e conta para as admissões do dia. Sem sessão, conta nem petição; repetir dá a mesma resposta (`group` como na admissão).",
      en: "During a group renewal, a device moves its identity into the new generation: `{ groupId, commitment, migration: { publicKey, signature } }`, signed (EdDSA-Poseidon) by the identity itself over the commitment and the group. The same commitment joins the new group and counts toward the day's admissions. No session, account or petition; repeating it gives the same answer (`group` as for admission).",
    },
  },
  {
    method: "POST",
    path: "/api/tickets/guest-email",
    kind: "write",
    description: {
      "pt-PT":
        "Pede por email um bilhete para assinar sem conta: `{ epochId, blinded, email, morePrivate, pendingId, locale? }`, com o bilhete cego para a chave de convidado da época. A assinatura cega, a chave da caixa de correio e uma cápsula selada da caixa de correio seguem só na ligação do email adiado, que não nomeia a petição. Quotas: a da caixa de correio, a de assinaturas sem conta por caixa de correio e por dia, e a parte do domínio. A mesma resposta e o mesmo tempo que `/api/tickets/email`; nada é emitido enquanto o administrador o tiver desligado.",
      en: "Asks by email for a ticket to sign without an account: `{ epochId, blinded, email, morePrivate, pendingId, locale? }`, with the blinded ticket for the epoch's guest key. The blind signature, the mailbox key and a sealed mailbox capsule travel only in the delayed email's link, which names no petition. Quotas: the mailbox's, signatures without an account per mailbox and per day, and the domain share. The same answer and timing as `/api/tickets/email`; nothing is issued while the administrator has it switched off.",
    },
  },
  {
    method: "POST",
    path: "/api/submissions/guest",
    kind: "write",
    description: {
      "pt-PT":
        "Uma assinatura sem conta, com o mesmo corpo que `/api/submissions`. A prova é feita com uma identidade descartável, único membro do seu próprio grupo: qualquer raiz é aceite, e a prova custa o mesmo trabalho que a de um membro. O bilhete tem de ter sido assinado com a chave de convidado da época, que só o email de assinatura sem conta emite, e a petição tem de aceitar assinaturas sem conta no documento assinado. A mesma resposta e o mesmo tempo que `/api/submissions`.",
      en: "A signature without an account, with the same body as `/api/submissions`. The proof is made with a throwaway identity, the only member of its own group: any root is accepted, and the proof costs the same work as a member's. The ticket must be signed with the epoch's guest key, which only the signing email without an account issues, and the petition's signed document must accept signatures without an account. The same answer and timing as `/api/submissions`.",
    },
  },
  {
    method: "POST",
    path: "/api/withdrawals/guest",
    kind: "write",
    description: {
      "pt-PT":
        "Retirar uma assinatura feita sem conta: `{ petitionId, ticket: { epochId, salt, randomizer, signature }, secret }`. `secret` é o segredo de retirada de 16 bytes, cuja marca vai cifrada no registo da assinatura; o site sela-o para o autor e não o guarda. O bilhete tem de ter sido assinado com a chave de retirada de convidado da época. Um aviso por bilhete por dia; a mesma resposta para todos.",
      en: "Withdrawing a signature made without an account: `{ petitionId, ticket: { epochId, salt, randomizer, signature }, secret }`. `secret` is the 16-byte withdrawal secret whose tag is sealed in the signature's record; the site seals it to the author and does not keep it. The ticket must be signed with the epoch's guest withdrawal key. One notice per ticket per day; the same answer for everyone.",
    },
  },
  {
    method: "POST",
    path: "/api/withdrawals/guest-email",
    kind: "write",
    description: {
      "pt-PT":
        "Pede por email um bilhete de retirada sem conta: `{ epochId, blinded, email, morePrivate, pendingId, locale? }`. A assinatura cega e a chave da caixa de correio seguem só na ligação do email adiado, que não nomeia a petição. A quota normal da caixa de correio; nunca desligado. A mesma resposta e o mesmo tempo que os outros pedidos de email.",
      en: "Asks by email for a withdrawal ticket without an account: `{ epochId, blinded, email, morePrivate, pendingId, locale? }`. The blind signature and the mailbox key travel only in the delayed email's link, which names no petition. The ordinary mailbox quota; never switched off. The same answer and timing as the other email requests.",
    },
  },
  {
    method: "POST",
    path: "/api/withdrawals/email",
    kind: "write",
    description: {
      "pt-PT":
        "Pede por email a confirmação de uma retirada guardada no dispositivo (sem sessão nem bilhete). A ligação leva só o identificador dessa retirada e não diz que petição é. Uma identidade cujo grupo fechou numa renovação junta `epochId` e `admissionBlinded` e volta a entrar no mesmo email, com as regras da admissão. Resposta e limite iguais aos dos emails de bilhetes.",
      en: "Asks by email to confirm a withdrawal kept on the device (no session, no ticket). The link carries only that withdrawal's id and does not say which petition it is. An identity whose group closed in a renewal adds `epochId` and `admissionBlinded` and rejoins in the same email, under the admission rules. The same answer and limit as ticket emails.",
    },
  },
  {
    method: "POST",
    path: "/api/withdrawals/challenge",
    kind: "write",
    description: {
      "pt-PT": "Um desafio de uso único para uma retirada.",
      en: "A single-use challenge for a withdrawal.",
    },
  },
  {
    method: "POST",
    path: "/api/reports/challenge",
    kind: "write",
    description: {
      "pt-PT": "Um desafio de uso único para uma denúncia, com o dia a que se refere.",
      en: "A single-use challenge for a report, with the day it belongs to.",
    },
  },
  {
    method: "POST",
    path: "/api/reports",
    kind: "write",
    description: {
      "pt-PT":
        "Envia uma denúncia (sem sessão). Leva a mesma prova de pertença ao grupo que uma assinatura, para um dos lugares de denúncia da conta nesse dia (`slot`, menos de `reportsPerAccountPerDay`), ligada à petição, ao motivo, ao texto e ao desafio. Guarda-se só o resumo da marca da prova, com o dia; a denúncia não diz que conta a enviou.",
      en: "Sends a report (no session). It carries the same group membership proof as a signature, for one of the account's report slots that day (`slot`, fewer than `reportsPerAccountPerDay`), bound to the petition, the reason, the text and the challenge. Only the hash of the proof's tag is kept, with the day; the report does not say which account sent it.",
    },
  },
  {
    method: "POST",
    path: "/api/tickets/email",
    kind: "write",
    description: {
      "pt-PT":
        "Pede um bilhete pelo email (sem sessão), com um pedido de admissão no grupo opcional (`admissionBlinded`). Resposta sempre igual; o email sai com atraso aleatório; limite por endereço e por semana.",
      en: "Asks for a ticket by email (no session), with an optional request for admission to the group (`admissionBlinded`). Always the same answer; the email leaves after a random delay; a limit per address per week.",
    },
  },
  {
    method: "POST",
    path: "/api/submissions",
    kind: "write",
    description: {
      "pt-PT":
        "Uma assinatura anónima: registo selado, prova de pertença Semaphore e bilhete. Resposta igual e com tempo mínimo, aceite ou não.",
      en: "An anonymous signature: sealed record, Semaphore membership proof and ticket. The same answer, padded to a minimum time, accepted or not.",
    },
  },
  {
    method: "POST",
    path: "/api/withdrawals",
    kind: "write",
    description: {
      "pt-PT":
        "Um aviso de retirada selado para o autor, com a prova de quem assinou. Resposta igual e com tempo mínimo.",
      en: "A withdrawal notice sealed to the author, carrying the signer's proof. The same answer, padded to a minimum time.",
    },
  },
];

const TEXT = {
  "pt-PT": {
    title: "Programadores",
    plain: "Explicação em palavras simples",
    source: "Código e versões",
    sourceText: "O código deste site está publicado:",
    sourceMissing: "Quem gere este site ainda não indicou onde publica o código.",
    build: "Compilação reproduzível",
    buildText:
      "`pnpm build` produz sempre os mesmos ficheiros a partir do mesmo código. O manifesto lista o SHA-384 de cada ficheiro. As páginas carregam os scripts e as folhas de estilo com integridade de sub-recurso (SRI) e só iniciam um Web Worker com bytes que correspondam ao seu hash; o código e os ficheiros de prova que um worker carrega são conferidos com os deles. Assim, um ficheiro alterado é recusado, exceto os dois service workers (a cópia offline do editor e a transferência de ficheiros): os navegadores não têm verificação de integridade para esses.",
    monitor:
      "`pnpm monitor --expected <hashes publicados>` confere os ficheiros servidos, o encadeamento do registo de transparência, as chaves de bilhetes e os documentos publicados, e guarda o estado entre execuções.",
    signatures: "Assinaturas de publicação e limites",
    signaturesText:
      "Cada petição é publicada com uma asserção WebAuthn do autor sobre o hash da versão; o hash fica no registo de transparência, e o monitor compara o documento servido com o registado. Os limites (o que o site poderia fazer com más intenções, e o que não consegue ver) estão em Termos e privacidade e no modelo de ameaças do repositório.",
    reads: "Leitura pública",
    writes: "Escritas anónimas usadas pelos navegadores",
    writesText: "Descritas para quem audita ou faz um relay, não como API de integração.",
    rules: "Regras para escritas",
    rulesItems: [
      "Todos os pedidos que não são GET precisam do cabeçalho Origin igual ao do site; um corpo tem de ser JSON.",
      "As escritas anónimas não leem cookies. O cookie de sessão é HttpOnly e SameSite=Strict.",
      "As escritas anónimas, e publicar uma petição ou uma atualização, levam uma pequena prova de trabalho: sem ela, ou com uma gasta ou caducada, a resposta é `work-needed` com um desafio novo, que o navegador resolve e devolve no cabeçalho `x-work` (`<desafio>.<contador>`). O custo cresce com o ritmo de pedidos de cada endereço.",
      "Ações sensíveis da conta pedem uma verificação recente com a chave de acesso (`freshSessionMinutes`).",
    ],
    limits: (limits: LimitValues) =>
      `Limites, definidos por quem gere o site e publicados no registo (entradas \`limits\`): ${limits.requestsPerIpPerMinute} pedidos por minuto por endereço de rede, de onde vem o limite de cada tipo de pedido (as escritas anónimas têm menos); ${limits.emailsPerAddressPerWeek} emails por endereço por semana; ${limits.admissionsPerDay} entradas novas no grupo por dia. Os dias (o dia em que uma petição fecha, por exemplo) são datas do calendário no fuso horário ${limits.timeZone}, também escolhido por quem gere o site; as horas estão em UTC.`,
  },
  en: {
    title: "Developers",
    plain: "Explanation in plain words",
    source: "Source and releases",
    sourceText: "This site's source is published:",
    sourceMissing: "Whoever runs this site has not said where the source is published.",
    build: "Reproducible build",
    buildText:
      "`pnpm build` always produces the same files from the same source. The manifest lists each file's SHA-384. Pages load scripts and stylesheets with subresource integrity (SRI) and start a Web Worker only from bytes that match its hash; the code and proving files a worker loads are checked against theirs. So a changed file is refused, except the two service workers (the editor's offline copy and file downloads): browsers have no integrity check for those.",
    monitor:
      "`pnpm monitor --expected <published hashes>` checks the files served, the transparency log's chain, the ticket keys and the published documents, and keeps its state between runs.",
    signatures: "Publication signatures and limits",
    signaturesText:
      "Each petition is published with the author's WebAuthn assertion over the version hash; the hash is in the transparency log, and the monitor compares the document served with the one logged. The limits (what the site could do with bad intent, and what it cannot see) are in Terms and privacy and in the repository's threat model.",
    reads: "Public reads",
    writes: "Anonymous writes used by browsers",
    writesText: "Described for auditors and relays, not as an integration API.",
    rules: "Rules for writes",
    rulesItems: [
      "Every request other than GET needs an Origin header equal to the site's; a body must be JSON.",
      "Anonymous writes read no cookies. The session cookie is HttpOnly and SameSite=Strict.",
      "Anonymous writes, and publishing a petition or an update, carry a small proof of work: without one, or with a spent or expired one, the answer is `work-needed` with a fresh challenge, which the browser solves and sends back in the `x-work` header (`<challenge>.<counter>`). Its cost grows with each address's request rate.",
      "Sensitive account actions ask for a recent check with the passkey (`freshSessionMinutes`).",
    ],
    limits: (limits: LimitValues) =>
      `Limits, set by the site's administrator and published in the log (\`limits\` entries): ${limits.requestsPerIpPerMinute} requests per minute per network address, from which each kind of request's own limit is derived (anonymous writes get fewer); ${limits.emailsPerAddressPerWeek} emails per address per week; ${limits.admissionsPerDay} new group entries per day. Days (a petition's closing day, for example) are calendar dates in the ${limits.timeZone} time zone, also set by the administrator; times are in UTC.`,
  },
} as const;

/** `code` spans in this page's own trusted text. */
function renderInlineCode(text: string): SafeHtml {
  return html`${text.split(/(`[^`]+`)/).map((part) => (part.startsWith("`") ? html`<code>${part.slice(1, -1)}</code>` : html`${part}`))}`;
}

export function developersView(t: Translator, config: SiteConfig, limits: LimitValues): SafeHtml {
  const locale = language(t.locale).documentation;
  const text = TEXT[locale];
  const endpointList = (kind: PublicEndpoint["kind"]) =>
    html`<ul class="endpoints">
      ${PUBLIC_ENDPOINTS.filter((endpoint) => endpoint.kind === kind).map(
        (endpoint) =>
          html`<li>
            <code>${endpoint.method} ${endpoint.path}</code><br />${renderInlineCode(endpoint.description[locale])}
          </li>`,
      )}
    </ul>`;
  return html`<h1>${text.title}</h1>
    <p><a href="/ajuda#simply">${text.plain}</a></p>
    <h2>${text.source}</h2>
    <p>
      ${
        config.site.sourceUrl
          ? html`${text.sourceText}
              <a href="${config.site.sourceUrl}" rel="noopener noreferrer">${config.site.sourceUrl}</a>`
          : text.sourceMissing
      }
    </p>
    <h2>${text.build}</h2>
    <p>${renderInlineCode(text.buildText)} <a href="/static/build/manifest.json">manifest.json</a></p>
    <p>${renderInlineCode(text.monitor)}</p>
    <h2>${text.signatures}</h2>
    <p>${text.signaturesText} <a href="/termos">${t.t("footer.terms")}</a></p>
    <h2>${text.reads}</h2>
    ${endpointList("read")}
    <h2>${text.writes}</h2>
    <p>${text.writesText}</p>
    ${endpointList("write")}
    <h2>${text.rules}</h2>
    <ul>
      ${text.rulesItems.map((item) => html`<li>${renderInlineCode(item)}</li>`)}
    </ul>
    <p>${text.limits(limits)}</p>`;
}
