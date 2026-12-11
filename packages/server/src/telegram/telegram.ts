import type * as Telegram from 'telegram-bot-api-types';
import type { EmailRender } from '../mail';
import type { Environment } from '../types';
import { Dao } from '../db';
import { loadSettings } from '../db/settings';
import {
    hydrateEmail,
    renderEmailDebugMode,
    renderEmailListMode,
    renderEmailPreviewMode,
    renderEmailSummaryMode,
    replyToEmail,
} from '../mail';
import {
    handleAddressCallback,
    handleAddressCommand,
    handleLabelReply,
    isAddressCommand,
    userOwnsMail,
} from './addresses';
import { createTelegramBotAPI } from './api';
import { promptKind, resolveButton, sendHelp } from './menu';
import { isAdmin, isStaff } from './roles';
import { handleFindCommand } from './search';

type TelegramMessageHandler = (message: Telegram.Message) => Promise<Response>;

function logTelegram(event: string, data?: Record<string, unknown>): void {
    console.log(`[telegram] ${event}${data ? ` ${JSON.stringify(data)}` : ''}`);
}

function logTelegramError(event: string, error: unknown, data?: Record<string, unknown>): void {
    const err = error as Error;
    console.error(
        `[telegram] ${event} ${JSON.stringify({
            ...data,
            message: err?.message || String(error),
            stack: err?.stack,
        })}`,
    );
}

async function logTelegramResponse(method: string, response: Response): Promise<void> {
    const data: Record<string, unknown> = {
        method,
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
    };
    if (!response.ok) {
        try {
            data.body = (await response.clone().text()).substring(0, 500);
        } catch (e) {
            data.bodyReadError = (e as Error).message;
        }
    }
    logTelegram('api.response', data);
}

/**
 * True the first time a chat runs /start, then remembered in D1 so the setup
 * prompt is only shown once.
 */
async function consumeFirstStart(env: Environment, chatId: number): Promise<boolean> {
    return await new Dao(env.DB).claimFirstStart(chatId);
}

function handleStartCommand(env: Environment): TelegramMessageHandler {
    return async (msg: Telegram.Message): Promise<Response> => {
        const { TELEGRAM_TOKEN, DOMAIN } = env;
        const isPrivate = msg.chat.type === 'private';
        let first = false;
        // Only private chats can launch the Mini App, so group /start must not
        // consume the first-time flag.
        if (isPrivate) {
            try {
                first = await consumeFirstStart(env, msg.chat.id);
            } catch (e) {
                logTelegramError('start.claim_error', e, { chatId: msg.chat.id });
            }
        }
        const params: Telegram.SendMessageParams = {
            chat_id: msg.chat.id,
            text: first
                ? 'Welcome! Open the Mini App to finish binding this bot.'
                : 'Open the mail Mini App to browse history, manage lists and settings.',
        };
        if (isPrivate) {
            params.reply_markup = {
                inline_keyboard: [
                    [
                        {
                            text: first ? 'Set Up & Open' : 'Open Mini App',
                            // The setup flag makes the Mini App bind the webhook on load.
                            web_app: {
                                url: `https://${DOMAIN}/#/inbox${first ? '?setup=1' : ''}`,
                            },
                        },
                    ],
                ],
            };
        }
        return await createTelegramBotAPI(TELEGRAM_TOKEN).sendMessage(params);
    };
}

/** Chat ids (or @usernames) allowed to interact with the bot commands. */
function allowedChats(env: Environment): string[] {
    return env.TELEGRAM_ID.split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

/** True when the update comes from a chat the owner configured in TELEGRAM_ID. */
function isAllowedChat(env: Environment, chat: Telegram.Chat): boolean {
    const allowed = allowedChats(env);
    if (allowed.includes(`${chat.id}`)) {
        return true;
    }
    const username = chat.username ? `@${chat.username}`.toLowerCase() : null;
    return username !== null && allowed.some(item => item.toLowerCase() === username);
}

async function handleReplyEmailCommand(message: Telegram.Message, env: Environment): Promise<void> {
    const { TELEGRAM_TOKEN, RESEND_API_KEY, DB } = env;
    const dao = new Dao(DB);
    const api = createTelegramBotAPI(TELEGRAM_TOKEN);
    const reply = async (text: string) => {
        await api.sendMessage({
            chat_id: message.chat.id,
            reply_parameters: {
                message_id: message.message_id,
            },
            text,
        });
    };
    if (!RESEND_API_KEY) {
        logTelegram('reply_email.disabled', { chatId: message.chat.id, messageId: message.message_id });
        await reply('Resend API is not enabled.');
        return;
    }
    if (!message.text) {
        await reply('Please provide a message to resend.');
        return;
    }
    try {
        const messageID = message.reply_to_message?.message_id;
        if (!messageID) {
            await reply('Please reply to a message to resend.');
            return;
        }
        const emailId = await dao.getEmailIdByTelegramMessage(message.chat.id, messageID);
        if (!emailId) {
            await reply('Message not found.');
            return;
        }
        const mail = await dao.getEmail(emailId);
        if (!mail) {
            await reply('Message not found or expired.');
            return;
        }
        logTelegram('reply_email.send', { chatId: message.chat.id, messageId: message.message_id, emailId });
        await replyToEmail(RESEND_API_KEY, mail, message.text);
        try {
            await dao.recordSentReply(mail, message.text);
        } catch (e) {
            // The reply itself went out; only the Sent-folder copy failed.
            logTelegramError('reply_email.record.failed', e, { chatId: message.chat.id, emailId });
        }
        await reply('Reply sent successfully.');
    } catch (e) {
        logTelegramError('reply_email.error', e, { chatId: message.chat.id, messageId: message.message_id });
        await reply((e as Error).message);
    }
}

async function telegramCommandHandler(message: Telegram.Message, env: Environment): Promise<void> {
    logTelegram('message.received', {
        chatId: message?.chat?.id,
        messageId: message?.message_id,
        chatType: message?.chat?.type,
        hasText: !!message?.text,
        isReply: !!message?.reply_to_message,
    });
    const text = message.text || '';
    // In groups Telegram appends the bot name: `/new@teamrelaymail_bot label`.
    const [head, ...rest] = text.split(' ');
    const command = text.startsWith('/') ? head.substring(1).split('@')[0].toLowerCase() : '';

    // The staff group only ever gets a pointer to the private chat: anything the
    // bot posts there is visible to every member.
    if (message.chat.type !== 'private' && isAddressCommand(command)) {
        let botUsername: string | undefined;
        try {
            const me = (await createTelegramBotAPI(env.TELEGRAM_TOKEN).getMeWithReturns()) as {
                result?: { username?: string };
            };
            botUsername = me.result?.username;
        } catch {
            botUsername = undefined;
        }
        await handleAddressCommand(env, message, command, rest.join(' '), botUsername);
        return;
    }

    // Private chats: admins and staff get the button menu. Staff use the bot
    // only here and only for their own addresses; admins fall through to the
    // Mini App and reply-to-email flows below.
    if (message.chat.type === 'private') {
        const admin = isAdmin(env, message.from?.id);
        if (!admin && !(await isStaff(env, message.from?.id))) {
            logTelegram('message.unauthorized_user', { chatId: message.chat.id, messageId: message.message_id });
            return;
        }
        // Answers to the bot's own prompts (search query, label).
        const prompt = promptKind(message);
        if (prompt === 'search') {
            await handleFindCommand(env, message, text, admin);
            return;
        }
        if (prompt === 'label') {
            await handleLabelReply(env, message, admin);
            return;
        }
        // Reply-keyboard buttons arrive as their label text.
        const button = command ? '' : resolveButton(text);
        const action = command || button;
        const args = command ? rest.join(' ') : '';
        if (action === 'help' || (action === 'start' && !admin)) {
            await sendHelp(env, message.chat.id, admin);
            return;
        }
        if (action && (await handleAddressCommand(env, message, action, args))) {
            logTelegram('command.address', { command: action, chatId: message.chat.id, admin });
            return;
        }
        if (!admin) {
            // Anything else from a team member: show the menu again.
            if (text || action) {
                await sendHelp(env, message.chat.id, false);
            }
            return;
        }
    }

    // Strangers get no response at all: commands, the Mini App card and the
    // reply-to-email flow are for the chats the owner configured.
    if (!isAllowedChat(env, message.chat)) {
        logTelegram('message.unauthorized_chat', { chatId: message.chat.id, messageId: message.message_id });
        return;
    }
    if (message?.reply_to_message) {
        await handleReplyEmailCommand(message, env);
        return;
    }
    if (!command) {
        // Plain chat text is not a command; stay quiet instead of answering
        // every message with the Mini App card.
        logTelegram('message.ignored', { chatId: message.chat.id, messageId: message.message_id });
        return;
    }
    if (await handleAddressCommand(env, message, command, rest.join(' '))) {
        logTelegram('command.address', { command, chatId: message.chat.id, messageId: message.message_id });
        return;
    }
    if (command === 'start') {
        logTelegram('command.start', { chatId: message.chat.id, messageId: message.message_id });
    } else {
        // /start is the only command; anything else just opens the Mini App.
        logTelegram('command.fallback', { command, chatId: message.chat.id, messageId: message.message_id });
    }
    await handleStartCommand(env)(message);
    if (message.chat.type === 'private') {
        await sendHelp(env, message.chat.id, true);
    }
}

async function telegramCallbackHandler(callback: Telegram.CallbackQuery, env: Environment): Promise<void> {
    const { TELEGRAM_TOKEN, DB, BUCKET } = env;

    const data = callback.data;
    const callbackId = callback.id;
    const chatId = callback.message?.chat?.id;
    const messageId = callback.message?.message_id;
    const api = createTelegramBotAPI(TELEGRAM_TOKEN);
    const dao = new Dao(DB);

    if (!data || !chatId || !messageId) {
        logTelegram('callback.missing_fields', {
            hasData: !!data,
            hasChatId: !!chatId,
            hasMessageId: !!messageId,
            callbackId,
        });
        return;
    }

    // Address buttons (label, on/off, new) have their own owner checks.
    if (data.startsWith('a:')) {
        await handleAddressCallback(env, callback);
        return;
    }

    // A button only proves the chat once received a notification: the inline
    // keyboard keeps working after the chat is removed from TELEGRAM_ID, so the
    // allowlist has to be re-checked here exactly like the command path does.
    const chat = callback.message?.chat;
    if (!chat) {
        logTelegram('callback.unauthorized_chat', { chatId, messageId, callbackId });
        return;
    }
    // Staff members may only open mail sent to their own addresses, checked per
    // email so a crafted callback cannot reach someone else's message.
    let staffOnly = false;
    if (!isAllowedChat(env, chat)) {
        const userId = callback.from?.id;
        const [action, target] = data.split(/:(.*)/) as [string, string];
        let allowed = false;
        if (chat.type === 'private' && `${userId}` === `${chatId}` && (await isStaff(env, userId))) {
            if (action === 'delete') {
                allowed = true;
            } else if (target) {
                const mail = await dao.getEmail(target);
                allowed = !!mail && (await userOwnsMail(env, userId, mail.recipient));
            }
        }
        if (!allowed) {
            logTelegram('callback.unauthorized_chat', { chatId, messageId, callbackId });
            return;
        }
        staffOnly = true;
    }

    logTelegram('callback.received', { data, callbackId, chatId, messageId });
    const settings = await loadSettings(env);
    // Editing back to the list view re-renders the keyboard, so it needs the
    // same chat type the initial notification used to keep the Open button out
    // of group chats — and out of staff chats, where the Mini App is admin-only.
    const chatType = staffOnly ? 'group' : callback.message?.chat?.type;
    const renderHandlerBuilder = (render: EmailRender): ((arg: string) => Promise<void>) => {
        return async (arg: string): Promise<void> => {
            const record = await dao.getEmail(arg);
            if (!record) {
                throw new Error('Error: Email not found or expired.');
            }
            const value = await hydrateEmail(record, BUCKET);
            const req = await render(value, env, settings, { chatType });
            const params: Telegram.EditMessageTextParams = {
                chat_id: chatId,
                message_id: messageId,
                ...req,
            };
            const response = await api.editMessageText(params);
            await logTelegramResponse('editMessageText', response);
        };
    };

    const deleteMessage = async (): Promise<void> => {
        const response = await api.deleteMessage({
            chat_id: chatId,
            message_id: messageId,
        });
        await logTelegramResponse('deleteMessage', response);
    };

    // Opens a search result as a new message, so the result list stays in place.
    const openAsNewMessage = async (arg: string): Promise<void> => {
        const record = await dao.getEmail(arg);
        if (!record) {
            throw new Error('Error: Email not found or expired.');
        }
        const value = await hydrateEmail(record, BUCKET);
        const req = await renderEmailListMode(value, env, settings, { chatType });
        const response = await api.sendMessage({ chat_id: chatId, ...req });
        await logTelegramResponse('sendMessage', response);
        await api.answerCallbackQuery({ callback_query_id: callbackId });
    };

    const handlers: { [key: string]: (arg: string) => Promise<void> } = {
        o: openAsNewMessage,
        p: renderHandlerBuilder(renderEmailPreviewMode),
        l: renderHandlerBuilder(renderEmailListMode),
        s: renderHandlerBuilder(renderEmailSummaryMode),
        delete: deleteMessage,
    };
    // Gate the action, not just the button: a Debug button rendered while DEBUG
    // was on must stop working once the variable is turned off.
    if (env.DEBUG === 'true' && !staffOnly) {
        handlers.d = renderHandlerBuilder(renderEmailDebugMode);
    }

    const [act, arg] = data.split(/:(.*)/) as [string, string];
    logTelegram('callback.parsed', { data, act, arg, chatId, messageId });
    if (handlers[act]) {
        try {
            await handlers[act](arg);
        } catch (e) {
            logTelegramError('callback.handler.error', e, { data, act, arg, chatId, messageId });
            const response = await api.answerCallbackQuery({
                callback_query_id: callbackId,
                text: (e as Error).message,
                show_alert: true,
            });
            await logTelegramResponse('answerCallbackQuery', response);
        }
        return;
    }
    logTelegram('callback.unknown_action', { data, act, arg, chatId, messageId });
}

export async function telegramWebhookHandler(req: Request, env: Environment): Promise<void> {
    const body = (await req.json()) as Telegram.Update;
    logTelegram('webhook.update', {
        updateId: body?.update_id,
        hasMessage: !!body?.message,
        hasCallbackQuery: !!body?.callback_query,
        keys: body ? Object.keys(body) : [],
    });
    if (body?.message) {
        await telegramCommandHandler(body.message, env);
        return;
    }
    if (body?.callback_query) {
        await telegramCallbackHandler(body.callback_query, env);
        return;
    }
    logTelegram('webhook.unhandled_update', { updateId: body?.update_id, keys: body ? Object.keys(body) : [] });
}
