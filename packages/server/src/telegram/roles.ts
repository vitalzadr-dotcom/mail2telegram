import type { Environment } from '../types';
import { createTelegramBotAPI } from './api';

/**
 * Two roles:
 *   - admin: a user id listed in TELEGRAM_ID. Sees every mail, every generated
 *     address and the Mini App.
 *   - staff: a current member of the STAFF_GROUP_ID chat. Sees only mail sent to
 *     the addresses they generated, in their private chat with the bot.
 * Membership is checked live, so removing someone from the group revokes access
 * immediately.
 */

const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);

/** Positive numeric ids in TELEGRAM_ID: the admins' private chats. */
export function adminIds(env: Environment): string[] {
    return (env.TELEGRAM_ID || '')
        .split(',')
        .map(item => item.trim())
        .filter(item => /^\d+$/.test(item));
}

export function isAdmin(env: Environment, userId: number | string | undefined): boolean {
    return userId !== undefined && adminIds(env).includes(`${userId}`);
}

export function staffGroupId(env: Environment): string {
    return (env.STAFF_GROUP_ID || '').trim();
}

export function isStaffGroup(env: Environment, chatId: number | string): boolean {
    const group = staffGroupId(env);
    return group !== '' && group === `${chatId}`;
}

/** True when the user is currently a member of the staff group. */
export async function isStaff(env: Environment, userId: number | string | undefined): Promise<boolean> {
    const group = staffGroupId(env);
    if (!group || userId === undefined) {
        return false;
    }
    try {
        const response = await createTelegramBotAPI(env.TELEGRAM_TOKEN).getChatMemberWithReturns({
            chat_id: group,
            user_id: Number(userId),
        });
        const member = (response as { ok?: boolean; result?: { status?: string; is_member?: boolean } }).result;
        if (!member?.status) {
            return false;
        }
        return MEMBER_STATUSES.has(member.status) || (member.status === 'restricted' && member.is_member === true);
    } catch (e) {
        console.error('[roles] staff.check.failed', `${userId}`, (e as Error).message);
        return false;
    }
}

/** Admin or staff: anyone allowed to use the bot in a private chat. */
export async function canUseBot(env: Environment, userId: number | string | undefined): Promise<boolean> {
    return isAdmin(env, userId) || (await isStaff(env, userId));
}
