import type * as Telegram from 'telegram-bot-api-types';
import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';

/**
 * Address generator commands: /new, /list, /off, /on.
 *
 * Email Routing's catch-all already accepts every local part on MAIL_DOMAIN,
 * so generating an address only means picking a random local part and
 * recording it with its label and author. /off marks an address disabled, and
 * the email handler rejects mail sent to it.
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const LOCAL_PART_LENGTH = 10;
const LIST_LIMIT = 30;

interface GeneratedAddressRow {
    address: string;
    label: string | null;
    created_by: string | null;
    disabled: number;
    created_at: string;
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function randomLocalPart(): string {
    const bytes = new Uint8Array(LOCAL_PART_LENGTH);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => ALPHABET[byte % ALPHABET.length]).join('');
}

function mailDomain(env: Environment): string {
    return (env.MAIL_DOMAIN || '').trim().toLowerCase();
}

function authorName(message: Telegram.Message): string {
    const from = message.from;
    if (!from) {
        return 'unknown';
    }
    if (from.username) {
        return `@${from.username}`;
    }
    return [from.first_name, from.last_name].filter(Boolean).join(' ') || `${from.id}`;
}

async function reply(env: Environment, message: Telegram.Message, html: string): Promise<void> {
    await createTelegramBotAPI(env.TELEGRAM_TOKEN).sendMessage({
        chat_id: message.chat.id,
        text: html,
        parse_mode: 'HTML',
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        link_preview_options: { is_disabled: true },
    } as Telegram.SendMessageParams);
}

/** Normalises user input to a full address on MAIL_DOMAIN, or null if it is not one. */
function normaliseAddress(input: string, domain: string): string | null {
    const value = input.trim().toLowerCase();
    if (!value) {
        return null;
    }
    const full = value.includes('@') ? value : `${value}@${domain}`;
    return full.endsWith(`@${domain}`) ? full : null;
}

async function handleNew(env: Environment, message: Telegram.Message, args: string): Promise<void> {
    const domain = mailDomain(env);
    const label = args.trim().slice(0, 100) || null;
    let address = '';
    // A collision on a 10-character random local part is practically impossible,
    // but retrying keeps the PRIMARY KEY from ever surfacing as an error.
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = `${randomLocalPart()}@${domain}`;
        const result = await env.DB.prepare(
            `INSERT OR IGNORE INTO generated_addresses (address, label, created_by, chat_id, disabled, created_at)
             VALUES (?, ?, ?, ?, 0, ?)`,
        )
            .bind(candidate, label, authorName(message), `${message.chat.id}`, new Date().toISOString())
            .run();
        if (result.meta.changes > 0) {
            address = candidate;
            break;
        }
    }
    if (!address) {
        await reply(env, message, 'Не вдалося згенерувати адресу, спробуйте ще раз.');
        return;
    }
    const labelLine = label ? `\nМітка: ${escapeHtml(label)}` : '';
    await reply(
        env,
        message,
        `📮 Нова адреса:\n<code>${address}</code>${labelLine}\n\nНатисніть на адресу, щоб скопіювати.`,
    );
}

async function handleList(env: Environment, message: Telegram.Message): Promise<void> {
    const { results } = await env.DB.prepare(
        `SELECT address, label, created_by, disabled, created_at
         FROM generated_addresses ORDER BY created_at DESC LIMIT ?`,
    )
        .bind(LIST_LIMIT)
        .all<GeneratedAddressRow>();
    if (!results || results.length === 0) {
        await reply(env, message, 'Адрес ще немає. Створіть першу: <code>/new мітка</code>');
        return;
    }
    const lines = results.map(row => {
        const state = row.disabled ? '⛔️' : '✅';
        const label = row.label ? ` — ${escapeHtml(row.label)}` : '';
        const author = row.created_by ? ` · ${escapeHtml(row.created_by)}` : '';
        const date = row.created_at.slice(0, 10);
        return `${state} <code>${row.address}</code>${label}\n      ${date}${author}`;
    });
    await reply(env, message, `Останні адреси (до ${LIST_LIMIT}):\n\n${lines.join('\n')}`);
}

async function handleToggle(
    env: Environment,
    message: Telegram.Message,
    args: string,
    disable: boolean,
): Promise<void> {
    const command = disable ? '/off' : '/on';
    const address = normaliseAddress(args.split(/\s+/)[0] || '', mailDomain(env));
    if (!address) {
        await reply(env, message, `Вкажіть адресу: <code>${command} адреса@${mailDomain(env)}</code>`);
        return;
    }
    const result = await env.DB.prepare(`UPDATE generated_addresses SET disabled = ? WHERE address = ?`)
        .bind(disable ? 1 : 0, address)
        .run();
    if (result.meta.changes === 0) {
        await reply(env, message, `Адреси <code>${escapeHtml(address)}</code> немає в списку згенерованих.`);
        return;
    }
    await reply(
        env,
        message,
        disable
            ? `⛔️ <code>${address}</code> вимкнено: листи на неї відхилятимуться.`
            : `✅ <code>${address}</code> знову приймає листи.`,
    );
}

/**
 * Handles an address command. Returns false when the command is not one of
 * these, so the caller can fall back to its default behaviour.
 */
export async function handleAddressCommand(
    env: Environment,
    message: Telegram.Message,
    command: string,
    args: string,
): Promise<boolean> {
    if (!['new', 'list', 'off', 'on'].includes(command)) {
        return false;
    }
    if (!mailDomain(env)) {
        await reply(env, message, 'Не задано MAIL_DOMAIN у змінних воркера.');
        return true;
    }
    try {
        if (command === 'new') {
            await handleNew(env, message, args);
        } else if (command === 'list') {
            await handleList(env, message);
        } else {
            await handleToggle(env, message, args, command === 'off');
        }
    } catch (e) {
        console.error('[telegram] address.command.error', command, (e as Error).message);
        await reply(env, message, `Помилка: ${escapeHtml((e as Error).message)}`);
    }
    return true;
}

/** True when the recipient is a generated address that has been switched off. */
export async function isDisabledGeneratedAddress(env: Environment, recipient: string): Promise<boolean> {
    const address = (recipient || '').trim().toLowerCase();
    if (!address) {
        return false;
    }
    try {
        const row = await env.DB.prepare(`SELECT disabled FROM generated_addresses WHERE address = ?`)
            .bind(address)
            .first<{ disabled: number }>();
        return row?.disabled === 1;
    } catch (e) {
        // A missing table (migration not applied yet) must never block delivery.
        console.error('[email] generated_address.check.failed', (e as Error).message);
        return false;
    }
}
