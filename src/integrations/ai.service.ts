import { GoogleGenAI, Type } from '@google/genai';
import OpenAI from 'openai';
import { env } from '../config/env';
import { AppError } from '../common/errors';

export interface BikeDoctorDiagnosis {
  possibleCauses: string[];
  severity: 'LOW' | 'MODERATE' | 'HIGH_SOS_ADVISED';
  safetyAdvice: string;
  recommendedServiceCategory: string;
  followUpQuestion: string;
  disclaimer: string;
  provider: 'gemini' | 'openai';
}

const DISCLAIMER =
  'Preliminary AI guidance only — not a certified mechanical inspection. Have a verified BIKE SOS mechanic inspect your two-wheeler before riding if unsafe.';

function createGeminiClient(): GoogleGenAI {
  if (!env.GEMINI_API_KEY) {
    throw new AppError(503, 'GEMINI_UNCONFIGURED', 'Gemini AI credentials are not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function createOpenAIClient(): OpenAI {
  if (!env.OPENAI_API_KEY) {
    throw new AppError(503, 'OPENAI_UNCONFIGURED', 'OpenAI credentials are not configured on the server.');
  }
  return new OpenAI({ apiKey: env.OPENAI_API_KEY });
}

export async function runBikeDoctorDiagnosis(params: {
  vehicleBrand: string;
  vehicleModel: string;
  odometerKm: number;
  symptomText: string;
  imageBase64?: string;
  imageMimeType?: string;
}): Promise<BikeDoctorDiagnosis> {
  const prompt = `You are BIKE SOS AI Bike Doctor for Indian two-wheelers.
Vehicle: ${params.vehicleBrand} ${params.vehicleModel} (${params.odometerKm} km).
Rider symptom: ${params.symptomText}
Provide preliminary mechanical possibilities, clear rider safety guidance, whether roadside SOS is advised, the single best service category (e.g., Electrical & Ignition, Tyre & Chain, Engine & Oil, Battery, Brakes, General Service), and 1 concise follow-up question.`;

  if (env.GEMINI_API_KEY) {
    try {
      const ai = createGeminiClient();
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (params.imageBase64 && params.imageMimeType) {
        parts.push({
          inlineData: {
            mimeType: params.imageMimeType,
            data: params.imageBase64,
          },
        });
      }
      parts.push({ text: prompt });

      const response = await ai.models.generateContent({
        model: env.GEMINI_IMAGE_MODEL || 'gemini-4-hydrogen',
        contents: { parts },
        config: {
          systemInstruction:
            'Always keep safety first. Never guarantee a remote diagnosis. Return strict JSON matching the schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              possibleCauses: { type: Type.ARRAY, items: { type: Type.STRING } },
              severity: { type: Type.STRING, enum: ['LOW', 'MODERATE', 'HIGH_SOS_ADVISED'] },
              safetyAdvice: { type: Type.STRING },
              recommendedServiceCategory: { type: Type.STRING },
              followUpQuestion: { type: Type.STRING },
            },
            required: [
              'possibleCauses',
              'severity',
              'safetyAdvice',
              'recommendedServiceCategory',
              'followUpQuestion',
            ],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as Omit<
        BikeDoctorDiagnosis,
        'disclaimer' | 'provider'
      >;
      return {
        ...parsed,
        disclaimer: DISCLAIMER,
        provider: 'gemini',
      };
    } catch (err) {
      if (!env.GEMINI_FALLBACK_MODE || !env.OPENAI_API_KEY) {
        throw new AppError(
          502,
          'AI_DIAGNOSIS_FAILED',
          err instanceof Error ? err.message : 'Unable to generate AI Bike Doctor response.'
        );
      }
    }
  }

  // Secondary OpenAI provider
  const openai = createOpenAIClient();
  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'Return JSON with keys: possibleCauses (string[]), severity (LOW|MODERATE|HIGH_SOS_ADVISED), safetyAdvice (string), recommendedServiceCategory (string), followUpQuestion (string).',
      },
      { role: 'user', content: prompt },
    ],
  });

  const content = completion.choices[0]?.message?.content || '{}';
  const parsed = JSON.parse(content) as Omit<BikeDoctorDiagnosis, 'disclaimer' | 'provider'>;
  return {
    ...parsed,
    disclaimer: DISCLAIMER,
    provider: 'openai',
  };
}

export async function runAdminAssistantSummary(params: {
  question: string;
  operationalSnapshot: Record<string, unknown>;
}): Promise<{ summary: string; recommendations: string[]; provider: 'openai' | 'gemini'; readOnlyNote: string }> {
  const systemMsg =
    'You are the read-only BIKE SOS Super Admin BI Analyst. Summarize operational metrics factually. You cannot authorize refunds, approve garages, or modify pricing.';
  const userMsg = `Question: ${params.question}\nMetrics JSON: ${JSON.stringify(params.operationalSnapshot)}`;

  if (env.OPENAI_API_KEY) {
    const openai = createOpenAIClient();
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `${systemMsg} Return JSON { summary: string, recommendations: string[] }.` },
        { role: 'user', content: userMsg },
      ],
    });
    const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}') as {
      summary: string;
      recommendations: string[];
    };
    return {
      ...parsed,
      provider: 'openai',
      readOnlyNote: 'Read-only BI insight. Financial & moderation actions require explicit Admin authorization.',
    };
  }

  if (env.GEMINI_API_KEY) {
    const ai = createGeminiClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: userMsg,
      config: {
        systemInstruction: systemMsg,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING },
            recommendations: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['summary', 'recommendations'],
        },
      },
    });
    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      summary: string;
      recommendations: string[];
    };
    return {
      ...parsed,
      provider: 'gemini',
      readOnlyNote: 'Read-only BI insight. Financial & moderation actions require explicit Admin authorization.',
    };
  }

  throw new AppError(503, 'AI_UNCONFIGURED', 'Configure GEMINI_API_KEY or OPENAI_API_KEY on the server.');
}
