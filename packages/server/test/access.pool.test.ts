import type { Environment } from '../src/types';
import type * as Telegram from 'telegram-bot-api-types';
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Dao } from '../src/db';
import { sendMailToTelegram } from '../src/handler/email';
import { telegramWebhookHandler } from '../src/telegram';
import { domainRecipients } from '../src/telegram/addresses';
import { adminIds, isAdmin } from '../src/telegram/roles';
import { parseQuery, searchEmails } from '../src/telegram/search';
import { resetStorage, testEnv } from './helpers';

const db = (env as unknown as { DB: Environment['DB'] }).DB;

const ADMIN = '1001';
const STAFF = '500';
const FORMER = '600';
const GROUP = '-1006088405098';

/** Members of the staff group, as Telegram's getChatMember would report them. */
const MEMBERSHIP: Record<string, string> = { [STAFF]: 'member', [FORMER]: 'left' };

interface Call {
    method: string;
    body: Record<string, unknown>;
}

let calls: Call[] = [];
let original: typeof fetch;

beforeEach(async () => {
    await resetStorage();
    calls = [];
    original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = String(input).split('/').pop() ?? '';
        const raw = init?.body;
        const body = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : {};
        calls.push({ method, body });
        if (method === 'getChatMember') {
            const status = MEMBERSHIP[`${body.user_id}`] ?? 'left';
            return Response.json({ ok: true, result: { status } });
        }
        if (method === 'getMe') {
            return Response.json({ ok: true, result: { username: 'team_bot' } });
        }
        return Response.json({ ok: true, result: { message_id: 1000 + calls.length } });
    }) as typeof fetch;
});
afterEach(() => {
    globalThis.fetch = original;
});

function configuration(): Environment {
    return testEnv({ TELEGRAM_ID: ADMIN, MAIL_DOMAIN: 'team.test', STAFF_GROUP_ID: GROUP });
}

async function seedAddress(address: string, owner: string | null): Promise<void> {
    await db
        .prepare(
            `INSERT INTO generated_addresses (address, label, created_by, owner_id, chat_id, disabled, created_at)
             VALUES (?, NULL, 'seed', ?, 'seed', 0, ?)`,
        )
        .bind(address, owner, new Date().toISOString())
        .run();
}

async function seedEmail(id: string, to: string): Promise<void> {
    await new Dao(db).insertEmail(
        {
            messageId: `${id}@test`,
            from: 'sender@example.com',
            fromName: null,
            to,
            cc: null,
            bcc: null,
            subject: 'Code',
            text: 'your code is 1234',
            html: null,
            inReplyTo: null,
            references: [],
            date: new Date().toISOString(),
            rawHeaders: null,
            attachments: [],
        },
        { id, folder: 'inbox', size: 10 },
    );
}

function sentTo(): string[] {
    return calls.filter(call => call.method === 'sendMessage').map(call => `${call.body.chat_id}`);
}

function messageUpdate(chat: Telegram.Chat, from: number, text: string): Request {
    return new Request('https://worker.test/telegram/test-token/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            update_id: 1,
            message: {
                message_id: 5,
                date: 0,
                chat,
                from: { id: from, is_bot: false, first_name: 'User' },
                text,
            },
        } satisfies Telegram.Update),
    });
}

function callbackUpdate(userId: number, data: string): Request {
    return new Request('https://worker.test/telegram/test-token/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            update_id: 2,
            callback_query: {
                id: 'cb',
                chat_instance: 'ci',
                from: { id: userId, is_bot: false, first_name: 'User' },
                data,
                message: { message_id: 9, date: 0, chat: { id: userId, type: 'private' } },
            },
        } satisfies Telegram.Update),
    });
}

describe('roles', () => {
    it('reads only positive numeric admin ids', () => {
        const e = testEnv({ TELEGRAM_ID: `${ADMIN}, ${GROUP}, @name` });
        expect(adminIds(e)).toEqual([ADMIN]);
        expect(isAdmin(e, Number(ADMIN))).toBe(true);
        expect(isAdmin(e, GROUP)).toBe(false);
    });

    it('matches only addresses on the mail domain', () => {
        const e = configuration();
        expect(domainRecipients(e, 'A <ABC@Team.test>, x@gmail.com, abc@team.test')).toEqual(['abc@team.test']);
        expect(domainRecipients(e, 'x@team.test.evil.com')).toEqual([]);
    });
});

describe('mail delivery by owner', () => {
    it('sends mail to the admin and the owning staff member', async () => {
        await seedAddress('owned@team.test', STAFF);
        await seedEmail('m1', 'owned@team.test');
        const mail = await new Dao(db).getEmail('m1');

        await sendMailToTelegram(mail!, configuration());

        expect(sentTo().toSorted()).toEqual([ADMIN, STAFF].toSorted());
        const staffMessage = calls.find(call => call.method === 'sendMessage' && `${call.body.chat_id}` === STAFF);
        // The Mini App shows every mail, so staff notifications carry no Open button.
        expect(JSON.stringify(staffMessage?.body.reply_markup)).not.toContain('web_app');
    });

    it('stops delivering to someone who left the group', async () => {
        await seedAddress('former@team.test', FORMER);
        await seedEmail('m2', 'former@team.test');
        const mail = await new Dao(db).getEmail('m2');

        await sendMailToTelegram(mail!, configuration());

        expect(sentTo()).toEqual([ADMIN]);
    });

    it('sends mail to unowned addresses to the admin only', async () => {
        await seedEmail('m3', 'test1@team.test');
        const mail = await new Dao(db).getEmail('m3');

        await sendMailToTelegram(mail!, configuration());

        expect(sentTo()).toEqual([ADMIN]);
    });
});

describe('address commands', () => {
    it('only points to the private chat when /new is sent in the group', async () => {
        await telegramWebhookHandler(
            messageUpdate({ id: Number(GROUP), type: 'supergroup', title: 'team' }, Number(STAFF), '/new@team_bot fb'),
            configuration(),
        );

        const count = await db.prepare('SELECT COUNT(*) AS n FROM generated_addresses').first<{ n: number }>();
        expect(count?.n).toBe(0);
        const reply = calls.find(call => call.method === 'sendMessage');
        expect(String(reply?.body.text)).toContain('особист');
    });

    it('creates an address owned by the staff member in a private chat', async () => {
        await telegramWebhookHandler(
            messageUpdate({ id: Number(STAFF), type: 'private', first_name: 'User' }, Number(STAFF), '/new fb'),
            configuration(),
        );

        const row = await db
            .prepare('SELECT owner_id, label FROM generated_addresses')
            .first<{ owner_id: string; label: string }>();
        expect(row).toEqual({ owner_id: STAFF, label: 'fb' });
    });

    it('ignores strangers completely', async () => {
        await telegramWebhookHandler(
            messageUpdate({ id: 777, type: 'private', first_name: 'User' }, 777, '/new'),
            configuration(),
        );

        const count = await db.prepare('SELECT COUNT(*) AS n FROM generated_addresses').first<{ n: number }>();
        expect(count?.n).toBe(0);
        expect(sentTo()).toEqual([]);
    });

    it('does not let staff disable someone else’s address', async () => {
        await seedAddress('admins@team.test', ADMIN);
        await telegramWebhookHandler(
            messageUpdate(
                { id: Number(STAFF), type: 'private', first_name: 'User' },
                Number(STAFF),
                '/off admins@team.test',
            ),
            configuration(),
        );

        const row = await db
            .prepare('SELECT disabled FROM generated_addresses WHERE address = ?')
            .bind('admins@team.test')
            .first<{ disabled: number }>();
        expect(row?.disabled).toBe(0);
    });
});

describe('notification buttons for staff', () => {
    it('opens the staff member’s own mail', async () => {
        await seedAddress('mine@team.test', STAFF);
        await seedEmail('own', 'mine@team.test');

        await telegramWebhookHandler(callbackUpdate(Number(STAFF), 'p:own'), configuration());

        expect(calls.some(call => call.method === 'editMessageText')).toBe(true);
    });

    it('refuses someone else’s mail even with a crafted callback', async () => {
        await seedAddress('other@team.test', ADMIN);
        await seedEmail('foreign', 'other@team.test');

        await telegramWebhookHandler(callbackUpdate(Number(STAFF), 'p:foreign'), configuration());

        expect(calls.some(call => call.method === 'editMessageText')).toBe(false);
    });
});

describe('search scope', () => {
    async function seedMail(id: string, to: string, from: string, subject: string, text: string): Promise<void> {
        await new Dao(db).insertEmail(
            {
                messageId: `${id}@test`,
                from,
                fromName: null,
                to,
                cc: null,
                bcc: null,
                subject,
                text,
                html: null,
                inReplyTo: null,
                references: [],
                date: new Date().toISOString(),
                rawHeaders: null,
                attachments: [],
            },
            { id, folder: 'inbox', size: 10 },
        );
    }

    beforeEach(async () => {
        await seedAddress('mine@team.test', STAFF);
        await seedAddress('theirs@team.test', ADMIN);
        await seedMail('s1', 'mine@team.test', 'noreply@google.com', 'Google code', 'code 1111');
        await seedMail('s2', 'theirs@team.test', 'noreply@google.com', 'Google code', 'code 2222');
        await seedMail('s3', 'mine@team.test', 'shop@100%_sale.com', 'Promo', 'discount');
    });

    it('limits staff to mail sent to their own addresses', async () => {
        const rows = await searchEmails(configuration(), 'any', 'google', { admin: false, ownerId: STAFF });
        expect(rows.map(row => row.id)).toEqual(['s1']);
    });

    it('lets the admin search everything', async () => {
        const rows = await searchEmails(configuration(), 'any', 'google', { admin: true });
        expect(rows.map(row => row.id).toSorted()).toEqual(['s1', 's2']);
    });

    it('searches by sender, recipient and body separately', async () => {
        const e = configuration();
        expect((await searchEmails(e, 'from', 'google', { admin: true })).length).toBe(2);
        expect((await searchEmails(e, 'to', 'theirs', { admin: true })).map(row => row.id)).toEqual(['s2']);
        expect((await searchEmails(e, 'text', '2222', { admin: true })).map(row => row.id)).toEqual(['s2']);
        expect(await searchEmails(e, 'to', 'theirs', { admin: false, ownerId: STAFF })).toEqual([]);
    });

    it('treats % and _ in the query literally', async () => {
        const e = configuration();
        expect((await searchEmails(e, 'from', '100%_sale', { admin: true })).map(row => row.id)).toEqual(['s3']);
        expect(await searchEmails(e, 'from', '%', { admin: false, ownerId: '999' })).toEqual([]);
    });

    it('parses field prefixes', () => {
        expect(parseQuery('from: Google')).toEqual({ field: 'from', term: 'Google' });
        expect(parseQuery('TO:abc')).toEqual({ field: 'to', term: 'abc' });
        expect(parseQuery('plain words')).toEqual({ field: 'any', term: 'plain words' });
    });

    it('refuses to open someone else’s search result', async () => {
        await telegramWebhookHandler(callbackUpdate(Number(STAFF), 'o:s2'), configuration());
        expect(calls.some(call => call.method === 'sendMessage')).toBe(false);

        await telegramWebhookHandler(callbackUpdate(Number(STAFF), 'o:s1'), configuration());
        expect(calls.some(call => call.method === 'sendMessage')).toBe(true);
    });
});
