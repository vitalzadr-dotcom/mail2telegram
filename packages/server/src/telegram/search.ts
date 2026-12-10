import type * as Telegram from 'telegram-bot-api-types';
import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';

/**
 * /find — search mail by address, sender or content.
 *
 *   /find google          matches sender, recipient, subject or body
 *   /find from:google     sender (address or display name) only
 *   /find to:k3m9x2       recipient only
 *   /find text:код        subject or body only
 *
 * Admins search every mail. Staff search only mail sent to addresses they own:
 * the ownership check is part of the SQL query itself, so a result outside a
 * member's scope can never be returned, whatever the search text.
 */

const RESULT_LIMIT = 10;
const MIN_QUERY_LENGTH = 2;

type Field = 'any' | 'from' | 'to' | 'text';

interface SearchRow {
    id: string;
    subject: string;
    sender: string;
    sender_name: string | null;
    recipient: string;
    date: string;
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** LIKE pattern for a literal substring: `%` and `_` in the query match themselves. */
function likePattern(value: string): string {
    return `%${value.toLowerCase().replace(/[\\%_]/g, char => `\\${char}`)}%`;
}

export function parseQuery(args: string): { field: Field; term: string } {
    const trimmed = args.trim();
    const match = /^(from|to|text):\s*(.*)$/i.exec(trimmed);
    if (match) {
        return { field: match[1].toLowerCase() as Field, term: match[2].trim() };
    }
    return { field: 'any', term: trimmed };
}

function like(column: string): string {
    return `lower(coalesce(${column}, '')) LIKE ? ESCAPE '\\'`;
}

/** WHERE clause for a field, with one bound pattern per `?`. */
function fieldCondition(field: Field): { sql: string; count: number } {
    // Large bodies live in R2 and the column only holds a pointer; matching the
    // pointer path would return nonsense hits, so those bodies are skipped.
    const body = `(${like('e.body_text')} AND e.body_text NOT LIKE 'bodies/%')`;
    switch (field) {
        case 'from':
            return { sql: `(${like('e.sender')} OR ${like('e.sender_name')})`, count: 2 };
        case 'to':
            return { sql: `(${like('e.recipient')} OR ${like('e.cc')})`, count: 2 };
        case 'text':
            return { sql: `(${like('e.subject')} OR ${body})`, count: 2 };
        default:
            return {
                sql: `(${like('e.sender')} OR ${like('e.sender_name')} OR ${like('e.recipient')} OR ${like('e.subject')} OR ${body})`,
                count: 5,
            };
    }
}

export async function searchEmails(
    env: Environment,
    field: Field,
    term: string,
    scope: { admin: true } | { admin: false; ownerId: string },
): Promise<SearchRow[]> {
    const condition = fieldCondition(field);
    const pattern = likePattern(term);
    const binds: unknown[] = Array.from({ length: condition.count }, () => pattern);
    // Staff only see mail whose recipient contains one of their own addresses.
    let ownership = '';
    if (!scope.admin) {
        ownership = `AND EXISTS (
            SELECT 1 FROM generated_addresses g
            WHERE g.owner_id = ? AND instr(lower(e.recipient), g.address) > 0
        )`;
        binds.push(scope.ownerId);
    }
    binds.push(RESULT_LIMIT);
    const { results } = await env.DB.prepare(
        `SELECT e.id, e.subject, e.sender, e.sender_name, e.recipient, e.date
         FROM emails e
         WHERE e.folder != 'sent' AND ${condition.sql} ${ownership}
         ORDER BY e.created_at DESC
         LIMIT ?`,
    )
        .bind(...binds)
        .all<SearchRow>();
    return results ?? [];
}

const FIELD_LABELS: Record<Field, string> = {
    any: 'усюди',
    from: 'у відправнику',
    to: 'в адресі отримувача',
    text: 'у темі та тексті',
};

export async function handleFindCommand(
    env: Environment,
    message: Telegram.Message,
    args: string,
    admin: boolean,
): Promise<void> {
    const api = createTelegramBotAPI(env.TELEGRAM_TOKEN);
    const send = (text: string, reply_markup?: Telegram.InlineKeyboardMarkup) =>
        api.sendMessage({
            chat_id: message.chat.id,
            text,
            parse_mode: 'HTML',
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
            link_preview_options: { is_disabled: true },
            ...(reply_markup ? { reply_markup } : {}),
        } as Telegram.SendMessageParams);

    const { field, term } = parseQuery(args);
    if (term.length < MIN_QUERY_LENGTH) {
        await send(
            [
                'Пошук листів:',
                '<code>/find google</code> — усюди',
                '<code>/find from:noreply@site.com</code> — за відправником',
                '<code>/find to:k3m9x2</code> — за вашою адресою',
                '<code>/find text:код</code> — у темі та тексті',
            ].join('\n'),
        );
        return;
    }
    const scope = admin
        ? ({ admin: true } as const)
        : ({ admin: false, ownerId: `${message.from?.id ?? ''}` } as const);
    const rows = await searchEmails(env, field, term, scope);
    if (rows.length === 0) {
        await send(`Нічого не знайдено ${FIELD_LABELS[field]} за «${escapeHtml(term)}».`);
        return;
    }
    const lines = rows.map((row, index) => {
        const from = row.sender_name ? `${row.sender_name} <${row.sender}>` : row.sender;
        const subject = row.subject || '(без теми)';
        return [
            `<b>${index + 1}.</b> ${escapeHtml(subject.slice(0, 80))}`,
            `    від: ${escapeHtml(from.slice(0, 80))}`,
            `    кому: ${escapeHtml(row.recipient.slice(0, 80))}`,
            `    ${escapeHtml(row.date.slice(0, 16).replace('T', ' '))}`,
        ].join('\n');
    });
    // One button per result opens that mail as a new message, so the list stays.
    const buttons = rows.map((row, index) => ({ text: `${index + 1}`, callback_data: `o:${row.id}` }));
    const keyboard: Telegram.InlineKeyboardButton[][] = [];
    for (let i = 0; i < buttons.length; i += 5) {
        keyboard.push(buttons.slice(i, i + 5));
    }
    const more = rows.length === RESULT_LIMIT ? `\n\nПоказано перші ${RESULT_LIMIT}. Уточніть запит, щоб звузити.` : '';
    await send(
        `🔎 Знайдено ${FIELD_LABELS[field]} за «${escapeHtml(term)}»:\n\n${lines.join('\n\n')}${more}\n\nНатисніть номер, щоб відкрити лист.`,
        { inline_keyboard: keyboard },
    );
}
