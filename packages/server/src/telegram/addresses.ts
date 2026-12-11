import type * as Telegram from 'telegram-bot-api-types';
import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';
import { isAdmin, isStaff, isStaffGroup } from './roles';
import { BUTTONS, sendLabelPrompt } from './menu';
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

function authorFromUser(from: Telegram.User | undefined): string {
    if (!from) {
        return 'unknown';
    }
    if (from.username) {
        return `@${from.username}`;
    }
    return [from.first_name, from.last_name].filter(Boolean).join(' ') || `${from.id}`;
}

/** Inline buttons under a single address: label it, and switch it off or on. */
function addressButtons(address: string, disabled: boolean): Telegram.InlineKeyboardMarkup {
    return {
        inline_keyboard: [
            [
                { text: '🏷 Мітка', callback_data: `a:l:${address}` },
                disabled
                    ? { text: '✅ Увімкнути', callback_data: `a:t:${address}` }
                    : { text: '⛔️ Вимкнути', callback_data: `a:t:${address}` },
            ],
        ],
    };
}

/** Inserts a random address owned by `owner`; returns it, or '' after repeated collisions. */
async function createAddress(
    env: Environment,
    owner: Telegram.User | undefined,
    chatId: number | string,
    label: string | null,
): Promise<string> {
    const domain = mailDomain(env);
    // A collision on a 10-character random local part is practically impossible,
    // but retrying keeps the PRIMARY KEY from ever surfacing as an error.
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = `${randomLocalPart()}@${domain}`;
        const result = await env.DB.prepare(
            `INSERT OR IGNORE INTO generated_addresses (address, label, created_by, owner_id, chat_id, disabled, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)`,
        )
            .bind(candidate, label, authorFromUser(owner), `${owner?.id ?? ''}`, `${chatId}`, new Date().toISOString())
            .run();
        if (result.meta.changes > 0) {
            return candidate;
        }
    }
    return '';
}

function newAddressText(address: string, label: string | null): string {
    const labelLine = label ? `\nМітка: ${escapeHtml(label)}` : '';
    return `📮 Нова адреса:\n<code>${address}</code>${labelLine}\n\nНатисніть на адресу, щоб скопіювати. Листи на неї приходитимуть сюди.`;
}

async function sendNewAddress(
    env: Environment,
    owner: Telegram.User | undefined,
    chatId: number | string,
    label: string | null,
    replyTo?: number,
): Promise<void> {
    const api = createTelegramBotAPI(env.TELEGRAM_TOKEN);
    const address = await createAddress(env, owner, chatId, label);
    await api.sendMessage({
        chat_id: chatId,
        parse_mode: 'HTML',
        text: address ? newAddressText(address, label) : 'Не вдалося згенерувати адресу, спробуйте ще раз.',
        ...(address ? { reply_markup: addressButtons(address, false) } : {}),
        ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    } as Telegram.SendMessageParams);
}

async function handleNew(env: Environment, message: Telegram.Message, args: string): Promise<void> {
    const label = args.trim().slice(0, 100) || null;
    await sendNewAddress(env, message.from, message.chat.id, label, message.message_id);
}

const LIST_TITLE_ADMIN = 'Усі адреси';
const LIST_TITLE_STAFF = 'Ваші адреси';

/** The address list as text plus one toggle button per address. */
async function renderList(
    env: Environment,
    userId: number | string | undefined,
    admin: boolean,
): Promise<{ text: string; reply_markup: Telegram.InlineKeyboardMarkup }> {
    const statement = admin
        ? env.DB.prepare(
              `SELECT address, label, created_by, owner_id, disabled, created_at
               FROM generated_addresses ORDER BY created_at DESC LIMIT ?`,
          ).bind(LIST_LIMIT)
        : env.DB.prepare(
              `SELECT address, label, created_by, owner_id, disabled, created_at
               FROM generated_addresses WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`,
          ).bind(`${userId ?? ''}`, LIST_LIMIT);
    const { results } = await statement.all<GeneratedAddressRow>();
    const newButton = [{ text: BUTTONS.new, callback_data: 'a:new' }];
    if (!results || results.length === 0) {
        return {
            text: 'Адрес ще немає. Створіть першу кнопкою нижче.',
            reply_markup: { inline_keyboard: [newButton] },
        };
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
    const rows = results.map(row => {
        const localPart = row.address.split('@')[0];
        const label = row.label ? ` · ${row.label.slice(0, 20)}` : '';
        return [
            {
                text: `${row.disabled ? '⛔️' : '✅'} ${localPart}${label}`,
                callback_data: `a:t:${row.address}`,
            },
        ];
    });
    const title = admin ? LIST_TITLE_ADMIN : LIST_TITLE_STAFF;
    return {
        text: `${title} (останні ${LIST_LIMIT}):\n\n${lines.join('\n')}\n\nНатисніть на адресу нижче, щоб вимкнути або увімкнути її.`,
        reply_markup: { inline_keyboard: [...rows, newButton] },
    };
}

async function handleList(env: Environment, message: Telegram.Message, admin: boolean): Promise<void> {
    const list = await renderList(env, message.from?.id, admin);
    await createTelegramBotAPI(env.TELEGRAM_TOKEN).sendMessage({
        chat_id: message.chat.id,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...list,
    } as Telegram.SendMessageParams);
}

/**
 * Sets `disabled` for an address the user may manage (any for admins, their own
 * for staff); the WHERE clause enforces ownership, so someone else's address
 * behaves exactly like a missing one. Returns the new state, or null.
 */
async function setDisabled(
    env: Environment,
    address: string,
    disabled: boolean | 'toggle',
    userId: number | string | undefined,
    admin: boolean,
): Promise<boolean | null> {
    const value = disabled === 'toggle' ? 'CASE disabled WHEN 1 THEN 0 ELSE 1 END' : disabled ? '1' : '0';
    const result = admin
        ? await env.DB.prepare(`UPDATE generated_addresses SET disabled = ${value} WHERE address = ?`)
              .bind(address)
              .run()
        : await env.DB.prepare(`UPDATE generated_addresses SET disabled = ${value} WHERE address = ? AND owner_id = ?`)
              .bind(address, `${userId ?? ''}`)
              .run();
    if (result.meta.changes === 0) {
        return null;
    }
    const row = await env.DB.prepare(`SELECT disabled FROM generated_addresses WHERE address = ?`)
        .bind(address)
        .first<{ disabled: number }>();
    return row?.disabled === 1;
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
    const state = await setDisabled(env, address, disable, message.from?.id, admin);
    if (state === null) {
        await reply(env, message, `Адреси <code>${escapeHtml(address)}</code> немає серед ваших.`);
        return;
    }
    await reply(
        env,
        message,
        state
            ? `⛔️ <code>${address}</code> вимкнено: листи на неї відхилятимуться.`
            : `✅ <code>${address}</code> знову приймає листи.`,
    );
}

/** Answer to the label prompt: `reply_to_message` names the address. */
export async function handleLabelReply(env: Environment, message: Telegram.Message, admin: boolean): Promise<void> {
    const domain = mailDomain(env);
    const address = domainRecipients(env, message.reply_to_message?.text || '')[0];
    const label = (message.text || '').trim().slice(0, 100);
    if (!address || !domain) {
        await reply(env, message, 'Не вдалося визначити адресу. Натисніть «🏷 Мітка» під адресою ще раз.');
        return;
    }
    if (!label) {
        await reply(env, message, 'Мітка порожня. Напишіть текст у відповідь на запит.');
        return;
    }
    const result = admin
        ? await env.DB.prepare(`UPDATE generated_addresses SET label = ? WHERE address = ?`).bind(label, address).run()
        : await env.DB.prepare(`UPDATE generated_addresses SET label = ? WHERE address = ? AND owner_id = ?`)
              .bind(label, address, `${message.from?.id ?? ''}`)
              .run();
    if (result.meta.changes === 0) {
        await reply(env, message, `Адреси <code>${escapeHtml(address)}</code> немає серед ваших.`);
        return;
    }
    await reply(env, message, `🏷 <code>${address}</code> — ${escapeHtml(label)}`);
}

/**
 * Inline buttons on address messages (`a:` callbacks). Private chats only, for
 * admins and staff; ownership is enforced in SQL like the commands.
 */
export async function handleAddressCallback(env: Environment, callback: Telegram.CallbackQuery): Promise<void> {
    const api = createTelegramBotAPI(env.TELEGRAM_TOKEN);
    const data = callback.data || '';
    const chat = callback.message?.chat;
    const messageId = callback.message?.message_id;
    const userId = callback.from?.id;
    const answer = (text?: string) =>
        api.answerCallbackQuery({ callback_query_id: callback.id, ...(text ? { text } : {}) });

    if (!chat || chat.type !== 'private' || `${chat.id}` !== `${userId}`) {
        return;
    }
    const admin = isAdmin(env, userId);
    if (!admin && !(await isStaff(env, userId))) {
        return;
    }

    if (data === 'a:new') {
        await sendNewAddress(env, callback.from, chat.id, null);
        await answer();
        return;
    }

    const [, action, rawAddress] = /^a:([tl]):(.+)$/.exec(data) ?? [];
    const address = normaliseAddress(rawAddress || '', mailDomain(env));
    if (!action || !address) {
        await answer();
        return;
    }

    if (action === 'l') {
        const owns = await env.DB.prepare(
            admin
                ? `SELECT 1 AS ok FROM generated_addresses WHERE address = ?`
                : `SELECT 1 AS ok FROM generated_addresses WHERE address = ? AND owner_id = ?`,
        )
            .bind(...(admin ? [address] : [address, `${userId}`]))
            .first<{ ok: number }>();
        if (!owns) {
            await answer('Адреси немає серед ваших');
            return;
        }
        await sendLabelPrompt(env, chat.id, address);
        await answer();
        return;
    }

    const state = await setDisabled(env, address, 'toggle', userId, admin);
    if (state === null) {
        await answer('Адреси немає серед ваших');
        return;
    }
    await answer(state ? '⛔️ Вимкнено' : '✅ Увімкнено');
    if (!messageId) {
        return;
    }
    // Refresh whichever message held the button: the list, or a single address card.
    const text = (callback.message as Telegram.Message | undefined)?.text || '';
    if (text.startsWith(LIST_TITLE_ADMIN) || text.startsWith(LIST_TITLE_STAFF)) {
        const list = await renderList(env, userId, admin);
        await api.editMessageText({
            chat_id: chat.id,
            message_id: messageId,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...list,
        } as Telegram.EditMessageTextParams);
    } else {
        await api.editMessageReplyMarkup({
            chat_id: chat.id,
            message_id: messageId,
            reply_markup: addressButtons(address, state),
        } as Telegram.EditMessageReplyMarkupParams);
    }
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
