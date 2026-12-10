import type * as Telegram from 'telegram-bot-api-types';
import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';
import { isAdmin, isStaff, isStaffGroup } from './roles';
import { handleFindCommand } from './search';

/**
 * Address generator commands: /new, /list, /off, /on.
 *
 * Email Routing's catch-all already accepts every local part on MAIL_DOMAIN,
 * so generating an address only means picking a random local part and
 * recording who owns it. The owner receives that address's mail in a private
 * chat; admins see everything. /off marks an address disabled, and the email
 * handler rejects mail sent to it.
 */

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const LOCAL_PART_LENGTH = 10;
const LIST_LIMIT = 30;
const ADDRESS_COMMANDS = new Set(['new', 'list', 'off', 'on', 'find']);

interface GeneratedAddressRow {
    address: string;
    label: string | null;
    created_by: string | null;
    owner_id: string | null;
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

export function mailDomain(env: Environment): string {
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
    const ownerId = `${message.from?.id ?? ''}`;
    let address = '';
    // A collision on a 10-character random local part is practically impossible,
    // but retrying keeps the PRIMARY KEY from ever surfacing as an error.
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = `${randomLocalPart()}@${domain}`;
        const result = await env.DB.prepare(
            `INSERT OR IGNORE INTO generated_addresses (address, label, created_by, owner_id, chat_id, disabled, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)`,
        )
            .bind(candidate, label, authorName(message), ownerId, `${message.chat.id}`, new Date().toISOString())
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
        `📮 Нова адреса:\n<code>${address}</code>${labelLine}\n\nНатисніть на адресу, щоб скопіювати. Листи на неї приходитимуть сюди.`,
    );
}

async function handleList(env: Environment, message: Telegram.Message, admin: boolean): Promise<void> {
    const ownerId = `${message.from?.id ?? ''}`;
    const statement = admin
        ? env.DB.prepare(
              `SELECT address, label, created_by, owner_id, disabled, created_at
               FROM generated_addresses ORDER BY created_at DESC LIMIT ?`,
          ).bind(LIST_LIMIT)
        : env.DB.prepare(
              `SELECT address, label, created_by, owner_id, disabled, created_at
               FROM generated_addresses WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`,
          ).bind(ownerId, LIST_LIMIT);
    const { results } = await statement.all<GeneratedAddressRow>();
    if (!results || results.length === 0) {
        await reply(env, message, 'Адрес ще немає. Створіть першу: <code>/new мітка</code>');
        return;
    }
    const lines = results.map(row => {
        const state = row.disabled ? '⛔️' : '✅';
        const label = row.label ? ` — ${escapeHtml(row.label)}` : '';
        // Admins see whose address it is; a staff list only holds their own.
        const owner = row.owner_id ? row.created_by || row.owner_id : 'без власника';
        const author = admin ? ` · ${escapeHtml(owner)}` : '';
        const date = row.created_at.slice(0, 10);
        return `${state} <code>${row.address}</code>${label}\n      ${date}${author}`;
    });
    const title = admin ? `Усі адреси (останні ${LIST_LIMIT}):` : `Ваші адреси (останні ${LIST_LIMIT}):`;
    await reply(env, message, `${title}\n\n${lines.join('\n')}`);
}

async function handleToggle(
    env: Environment,
    message: Telegram.Message,
    args: string,
    disable: boolean,
    admin: boolean,
): Promise<void> {
    const command = disable ? '/off' : '/on';
    const address = normaliseAddress(args.split(/\s+/)[0] || '', mailDomain(env));
    if (!address) {
        await reply(env, message, `Вкажіть адресу: <code>${command} адреса@${mailDomain(env)}</code>`);
        return;
    }
    const ownerId = `${message.from?.id ?? ''}`;
    // Staff can only touch their own addresses; the WHERE clause enforces it, so
    // someone else's address looks exactly like a missing one.
    const result = admin
        ? await env.DB.prepare(`UPDATE generated_addresses SET disabled = ? WHERE address = ?`)
              .bind(disable ? 1 : 0, address)
              .run()
        : await env.DB.prepare(`UPDATE generated_addresses SET disabled = ? WHERE address = ? AND owner_id = ?`)
              .bind(disable ? 1 : 0, address, ownerId)
              .run();
    if (result.meta.changes === 0) {
        await reply(env, message, `Адреси <code>${escapeHtml(address)}</code> немає серед ваших.`);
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

export function isAddressCommand(command: string): boolean {
    return ADDRESS_COMMANDS.has(command);
}

/**
 * Handles an address command. Returns false when the command is not one of
 * these, so the caller can fall back to its default behaviour.
 *
 * In the staff group the commands only point people to the private chat:
 * anything the bot posts in the group is visible to every member.
 */
export async function handleAddressCommand(
    env: Environment,
    message: Telegram.Message,
    command: string,
    args: string,
    botUsername?: string,
): Promise<boolean> {
    if (!isAddressCommand(command)) {
        return false;
    }
    if (message.chat.type !== 'private') {
        if (isStaffGroup(env, message.chat.id) || isAdmin(env, message.from?.id)) {
            const link = botUsername ? ` @${botUsername}` : '';
            await reply(
                env,
                message,
                `Адреси та пошук листів доступні лише в особистому чаті, щоб їх не бачили інші. Напишіть боту${link} в особисті: /start, потім /new.`,
            );
        }
        return true;
    }
    const admin = isAdmin(env, message.from?.id);
    if (!admin && !(await isStaff(env, message.from?.id))) {
        // Not a member of the team: stay silent like for any stranger.
        return true;
    }
    if (!mailDomain(env)) {
        await reply(env, message, 'Не задано MAIL_DOMAIN у змінних воркера.');
        return true;
    }
    try {
        if (command === 'new') {
            await handleNew(env, message, args);
        } else if (command === 'list') {
            await handleList(env, message, admin);
        } else if (command === 'find') {
            await handleFindCommand(env, message, args, admin);
        } else {
            await handleToggle(env, message, args, command === 'off', admin);
        }
    } catch (e) {
        console.error('[telegram] address.command.error', command, (e as Error).message);
        await reply(env, message, `Помилка: ${escapeHtml((e as Error).message)}`);
    }
    return true;
}

/** Every address on MAIL_DOMAIN found in a recipient header value, lower-cased. */
export function domainRecipients(env: Environment, recipient: string): string[] {
    const domain = mailDomain(env);
    if (!domain) {
        return [];
    }
    const matches = (recipient || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+/g) || [];
    return [...new Set(matches.filter(address => address.endsWith(`@${domain}`)))];
}

/** Telegram user ids owning any of the given addresses (disabled ones included). */
export async function ownersOf(env: Environment, addresses: string[]): Promise<string[]> {
    if (addresses.length === 0) {
        return [];
    }
    try {
        const placeholders = addresses.map(() => '?').join(', ');
        const { results } = await env.DB.prepare(
            `SELECT DISTINCT owner_id FROM generated_addresses WHERE owner_id IS NOT NULL AND owner_id != '' AND address IN (${placeholders})`,
        )
            .bind(...addresses)
            .all<{ owner_id: string }>();
        return (results || []).map(row => row.owner_id).filter(Boolean);
    } catch (e) {
        console.error('[email] generated_address.owner.failed', (e as Error).message);
        return [];
    }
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

/** True when the user owns an address the mail was sent to. */
export async function userOwnsMail(env: Environment, userId: number | string, recipient: string): Promise<boolean> {
    const owners = await ownersOf(env, domainRecipients(env, recipient));
    return owners.includes(`${userId}`);
}
