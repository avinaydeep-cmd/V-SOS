import { env } from '../config/env';
import { AppError } from '../common/errors';

export interface SmsDispatchResult {
  delivered: boolean;
  provider: 'fast2sms' | 'dev_fallback';
  requestId?: string;
}

export async function sendOtpViaFast2SMS(localTenDigitPhone: string, otpCode: string): Promise<SmsDispatchResult> {
  if (!env.FAST2SMS_API_KEY) {
    if (env.OTP_DEV_FALLBACK_ENABLED) {
      return { delivered: true, provider: 'dev_fallback' };
    }
    throw new AppError(
      503,
      'SMS_PROVIDER_UNCONFIGURED',
      'Fast2SMS credentials are not configured on the server.'
    );
  }

  const payload = {
    route: env.FAST2SMS_ROUTE || 'dlt',
    sender_id: env.FAST2SMS_SENDER_ID || 'BKSOS',
    message: env.FAST2SMS_TEMPLATE_ID || undefined,
    variables_values: otpCode,
    numbers: localTenDigitPhone.replace(/\D/g, '').slice(-10),
  };

  const response = await fetch('https://www.fast2sms.com/dev/bulkV2', {
    method: 'POST',
    headers: {
      authorization: env.FAST2SMS_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = (await response.json().catch(() => ({}))) as {
    return?: boolean;
    request_id?: string;
    message?: string | string[];
  };

  if (!response.ok || data.return === false) {
    throw new AppError(502, 'FAST2SMS_DELIVERY_FAILED', 'Unable to deliver OTP SMS right now.');
  }

  return {
    delivered: true,
    provider: 'fast2sms',
    requestId: data.request_id,
  };
}
