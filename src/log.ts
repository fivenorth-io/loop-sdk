import { extractErrorCode } from './errors';
import { MessageType } from './types';

const words = (...parts: unknown[]) => parts.filter(part => part && ['string', 'number'].includes(typeof part)).join(' ');

export function describeMessage(message: any): string {
    const requestId = message?.request_id || message?.payload?.request_id;
    const rejectCode = message?.type === MessageType.REJECT_REQUEST ? message.payload?.code : undefined;
    return words(message?.type, requestId, message?.payload?.status, extractErrorCode(message) ?? rejectCode);
}

export function describeError(error: any): string {
    const code = error?.code ?? / with status (\d{3})\.$/.exec(error?.message)?.[1];
    // Chrome writes a frame as "    at name (url:1:2)", Firefox and Safari as "name@url:1:2"
    const frames = String(error?.stack).split('\n')
        .filter(line => /^ {4}at |^\S*@\S+:\d+:\d+$/.test(line))
        .map(line => line.replace(/(:\/\/[^\s?#]*)[?#]\S*(?=:\d+:\d+)/g, '$1'));
    return [words(error?.name, code), ...frames].join('\n');
}
