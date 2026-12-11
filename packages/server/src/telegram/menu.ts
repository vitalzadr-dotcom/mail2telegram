import type * as Telegram from 'telegram-bot-api-types';
import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';

/**
 * Button menu for private chats.
 *
 * A persistent reply keyboard carries the main actions; tapping a button sends
 * its label as plain text, which resolveButton() maps back to a command. Inputs
 * the bot needs (a search query, a label) are asked for with a force-reply
 * prompt; the user's answer arrives as a reply to that prompt and is routed by
 * promptKind().
 */

export const BUTTONS = {
    new: '📮 Нова адреса',
    list: '📋 Мої адреси',
    find: '🔎 Пошук',
    help: '❓ Допомога',
} as const;

const BUTTON_COMMANDS: Record<string, string> = Object.fromEntries(
    Object.entries(BUTTONS).map(([command, label]) => [label, command]),
);

/** The command a reply-keyboard button stands for, or '' for other text. */
export function resolveButton(text: string): string {
    return BUTTON_COMMANDS[text.trim()] ?? '';
}

export function mainKeyboard(): Telegram.ReplyKeyboardMarkup {
    return {
        keyboard: [
            [{ text: BUTTONS.new }, { text: BUTTONS.list }],
            [{ text: BUTTONS.find }, { text: BUTTONS.help }],
        ],
        resize_keyboard: true,
        is_persistent: true,
    };
}

export const SEARCH_PROMPT = '🔎 Що шукаємо?';
export const LABEL_PROMPT = '🏷 Мітка для ';

/** Which force-reply prompt this message answers, if any. */
export function promptKind(message: Telegram.Message): 'search' | 'label' | null {
    const replied = message.reply_to_message;
    if (!replied?.from?.is_bot) {
        return null;
    }
    const text = replied.text || '';
    if (text.startsWith(SEARCH_PROMPT)) {
        return 'search';
    }
    if (text.startsWith(LABEL_PROMPT)) {
        return 'label';
    }
    return null;
}

export async function sendSearchPrompt(env: Environment, chatId: number | string): Promise<void> {
    await createTelegramBotAPI(env.TELEGRAM_TOKEN).sendMessage({
        chat_id: chatId,
        parse_mode: 'HTML',
        text: [
            `${SEARCH_PROMPT}`,
            'Напишіть у відповідь: адресу, відправника або слово з листа.',
            '',
            'Точніше: <code>from:google</code> — відправник, <code>to:k3m9</code> — ваша адреса, <code>text:код</code> — тема й текст.',
        ].join('\n'),
        reply_markup: { force_reply: true, input_field_placeholder: 'google, код, k3m9…' },
    } as Telegram.SendMessageParams);
}

export async function sendLabelPrompt(env: Environment, chatId: number | string, address: string): Promise<void> {
    await createTelegramBotAPI(env.TELEGRAM_TOKEN).sendMessage({
        chat_id: chatId,
        text: `${LABEL_PROMPT}${address}\nНапишіть мітку у відповідь на це повідомлення (до 100 символів).`,
        reply_markup: { force_reply: true, input_field_placeholder: 'facebook, google ads…' },
    } as Telegram.SendMessageParams);
}

export async function sendHelp(env: Environment, chatId: number | string, admin: boolean): Promise<void> {
    const lines = [
        admin ? 'Ви — адміністратор: бачите всі адреси й усі листи.' : 'Тут ви отримуєте листи на свої адреси.',
        '',
        `<b>${BUTTONS.new}</b> — створити адресу. Під нею можна додати мітку або вимкнути її.`,
        `<b>${BUTTONS.list}</b> — ${admin ? 'усі адреси' : 'ваші адреси'}; натисніть на адресу, щоб вимкнути чи увімкнути.`,
        `<b>${BUTTONS.find}</b> — пошук листів за адресою, відправником або текстом.`,
        '',
        'Листи приходять сюди автоматично, з кнопкою Preview для повного тексту.',
    ];
    await createTelegramBotAPI(env.TELEGRAM_TOKEN).sendMessage({
        chat_id: chatId,
        parse_mode: 'HTML',
        text: lines.join('\n'),
        reply_markup: mainKeyboard(),
    } as Telegram.SendMessageParams);
}
