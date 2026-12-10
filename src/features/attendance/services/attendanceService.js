import { z } from 'zod'
import { apiService, ApiRequestError } from '@/shared/infrastructure/http/apiService'
import {
  parseApiResponse,
  parseApiInput,
  parsePage,
  pageParamsSchema,
} from '@/shared/infrastructure/http/apiContracts'
import { optionalPhoneSchema } from '@/shared/schemas/fieldSchemas'
import { normalizePhoto } from '@/shared/lib/image'
import { getConvictedById } from '@/features/convicteds'

const employmentStatus = z.enum(['FORMAL_WORK', 'INFORMAL_WORK', 'UNEMPLOYED'])
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'UUID inválido.')
const periodSchema = z
  .object({
    year: z.number().int().min(1).max(9998).optional(),
    month: z.number().int().min(1).max(12).optional(),
  })
  .refine(({ year, month }) => month === undefined || year !== undefined, {
    path: ['year'],
    message: 'Selecione um ano para filtrar por mês.',
  })
const dateRangeSchema = z.object({
  startDate: z.iso.date().optional(),
  endDate: z.iso.date().optional(),
})
const addressSchema = z.object({
  zip_code: z.string(),
  street: z.string(),
  number: z.string(),
  complement: z.string().nullable().optional(),
  neighborhood: z.string(),
  city: z.string(),
  state: z.string(),
})
const responseSchema = z.object({
  id: z.string(),
  convicted_id: z.string(),
  process_id: z.string().nullish(),
  no_process_declared: z.boolean().optional().default(false),
  process_number: z.string().nullish(),
  receipt_issued: z.boolean().optional(),
  photo_available: z.boolean().optional(),
  address: addressSchema,
  phone: z.string().nullish(),
  employment_status: employmentStatus,
  user_id: z.string(),
  user_name: z.string().nullish(),
  created_at: z.string(),
  updated_at: z.string(),
})
const required = z.string().trim().min(1, 'Campo obrigatório.')
const inputSchema = z
  .object({
    convictedId: uuid,
    processId: uuid.nullish(),
    noProcessDeclared: z.boolean().default(false),
    observation: z
      .string()
      .trim()
      .max(1000, 'A observação deve ter no máximo 1.000 caracteres.')
      .optional(),
    employmentStatus,
    phone: optionalPhoneSchema,
    address: z.object({
      zipCode: required
        .transform((zip) => zip.replace(/\D/g, ''))
        .refine((zip) => /^\d{8}$/.test(zip), 'Informe um CEP com 8 dígitos.'),
      street: required,
      number: required,
      complement: z.string().nullable().optional(),
      neighborhood: required,
      city: required,
      state: required
        .transform((state) => state.toUpperCase())
        .refine((state) => /^[A-Z]{2}$/.test(state), 'Informe a UF com duas letras.'),
    }),
  })
  .refine((data) => (data.noProcessDeclared ? data.processId == null : Boolean(data.processId)), {
    path: ['noProcessDeclared'],
    message: 'Selecione um processo ou declare sua ausência, sem informar as duas opções.',
  })
const toAttendance = (item) => ({
  id: item.id,
  convictedId: item.convicted_id,
  processId: item.process_id ?? null,
  noProcessDeclared: item.no_process_declared,
  processNumber: item.process_number,
  receiptIssued: item.receipt_issued,
  photoAvailable: item.photo_available,
  address: {
    zipCode: item.address.zip_code,
    street: item.address.street,
    number: item.address.number,
    complement: item.address.complement || '',
    neighborhood: item.address.neighborhood,
    city: item.address.city,
    state: item.address.state,
  },
  phone: item.phone,
  employmentStatus: item.employment_status,
  userId: item.user_id,
  operatorName: item.user_name || null,
  createdAt: item.created_at,
  updatedAt: item.updated_at,
})
let revision = 0
const listeners = new Set()
let receiptRevision = 0
const receiptListeners = new Set()
/** Subscribes to invalidation only; no attendance data is persisted or cached globally. */
export const subscribeAttendanceChanges = (listener) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const getAttendanceRevision = () => revision
/** Receipt reads change document availability, not attendance counts or periods. */
export const subscribeReceiptChanges = (listener) => {
  receiptListeners.add(listener)
  return () => receiptListeners.delete(listener)
}
export const getReceiptRevision = () => receiptRevision

async function enrich(items, options = {}, identities = new Map()) {
  const ids = [...new Set(items.map((item) => item.convictedId))].filter(
    (id) => !identities.has(id)
  )
  for (let start = 0; start < ids.length; start += 4) {
    await Promise.all(
      ids.slice(start, start + 4).map(async (id) => {
        try {
          identities.set(id, await getConvictedById(id, options))
        } catch (error) {
          if (error.name === 'AbortError' || error.kind === 'auth') throw error
          identities.set(id, null)
        }
      })
    )
  }
  return items.map((item) => {
    const convicted = identities.get(item.convictedId)
    return {
      ...item,
      convictedName: convicted?.fullName || 'Indisponível',
      convictedCpf: convicted?.cpf || 'Indisponível',
      processNumber: item.noProcessDeclared
        ? null
        : item.processNumber ||
          convicted?.processes?.find((process) => process.id === item.processId)?.number ||
          null,
      verificationCode: item.id,
    }
  })
}
async function readPage({
  convictedId,
  search,
  year,
  month,
  startDate,
  endDate,
  page = 0,
  size = 20,
  signal,
  timeoutMs,
} = {}) {
  const params = new URLSearchParams(parseApiInput(pageParamsSchema, { page, size }))
  const period = parseApiInput(periodSchema, { year, month })
  const dateRange = parseApiInput(dateRangeSchema, {
    startDate: startDate || undefined,
    endDate: endDate || undefined,
  })
  if (period.year !== undefined) params.set('year', String(period.year))
  if (period.month !== undefined) params.set('month', String(period.month))
  if (dateRange.startDate !== undefined) params.set('startDate', dateRange.startDate)
  if (dateRange.endDate !== undefined) params.set('endDate', dateRange.endDate)
  if (search?.trim()) params.set('search', search.trim())
  const exactId = convictedId === undefined ? undefined : parseApiInput(uuid, convictedId)
  if (exactId) params.set('convictedId', exactId)

  const itemSchema = exactId
    ? responseSchema
        .required({ receipt_issued: true, photo_available: true })
        .refine((item) => item.convicted_id.toLowerCase() === exactId.toLowerCase())
    : responseSchema
  return parsePage(
    await apiService.get(`/attendance?${params}`, { signal, timeoutMs }),
    itemSchema,
    toAttendance
  )
}

/** Official /attendance contract. Canonical data, ApiRequestError, no local persistence. */
export const attendanceService = {
  async listMonths(year, options) {
    const period = parseApiInput(periodSchema, { year })
    if (period.year === undefined)
      throw new ApiRequestError('Selecione um ano.', { kind: 'validation' })
    return parseApiResponse(
      z.object({ counts: z.array(z.number().int().nonnegative()).length(12) }),
      await apiService.get(`/attendance/months?year=${period.year}`, options)
    ).counts
  },
  async listYears(options) {
    return parseApiResponse(
      z.object({ years: z.array(z.number().int().min(1).max(9998)).min(1) }),
      await apiService.get('/attendance/years', options)
    ).years
  },
  /** Adds identity data, reusing the detail already loaded by the profile when available. */
  async list({ convicted, ...params } = {}) {
    const page = await readPage(params)
    const identities = new Map(convicted ? [[convicted.id, convicted]] : [])
    return { ...page, items: await enrich(page.items, params, identities) }
  },
  /** Complete dataset for dashboard metrics only. Every backend request stays paginated. */
  async listAll(options = {}) {
    const first = await readPage({ size: 100, ...options })
    const items = [...first.items]
    for (let page = 1; page < first.totalPages; page++)
      items.push(...(await readPage({ page, size: 100, ...options })).items)
    return { ...first, items: await enrich(items, options) }
  },
  /** Gets an attendance snapshot and current identity display fields. */
  async getById(id, options) {
    const record = toAttendance(
      parseApiResponse(responseSchema, await apiService.get(`/attendance/${id}`, options))
    )
    return (await enrich([record], options))[0]
  },
  /** Normalizes JPEG/PNG input and creates attendance with JSON `data` + JPEG `photo`. */
  async create({ photo, ...input }, options) {
    const parsed = inputSchema.safeParse(input)
    if (!parsed.success)
      throw new ApiRequestError('Verifique os dados do atendimento.', {
        kind: 'validation',
        fields: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      })
    let blob
    try {
      blob = await normalizePhoto(photo)
    } catch (cause) {
      throw new ApiRequestError('Use uma foto JPEG ou PNG de até 5 MiB.', {
        kind: 'validation',
        fields: [{ field: 'photo', message: 'Foto inválida.' }],
        cause,
      })
    }
    const data = parsed.data
    const form = new FormData()
    form.append(
      'data',
      new Blob(
        [
          JSON.stringify({
            convicted_id: data.convictedId,
            process_id: data.processId ?? null,
            no_process_declared: data.noProcessDeclared,
            address: {
              zip_code: data.address.zipCode,
              street: data.address.street,
              number: data.address.number,
              complement: data.address.complement?.trim() || null,
              neighborhood: data.address.neighborhood,
              city: data.address.city,
              state: data.address.state,
            },
            phone: data.phone,
            employment_status: data.employmentStatus,
            observation: data.observation || null,
          }),
        ],
        { type: 'application/json' }
      )
    )
    form.append('photo', blob, 'attendance-photo.jpg')
    const record = toAttendance(
      parseApiResponse(responseSchema, await apiService.post('/attendance', form, options))
    )
    revision += 1
    listeners.forEach((listener) => listener())
    return record
  },
  /** Returns the protected presence photo as Blob. */
  getPhoto: (id, options) => apiService.getBlob(`/attendance/${id}/photo`, options),
  /** Returns the official PDF as Blob; disposition is inline or attachment. */
  async getReceipt(id, { disposition = 'inline', ...options } = {}) {
    parseApiInput(z.enum(['inline', 'attachment']), disposition)
    const blob = await apiService.getBlob(
      `/attendance/${id}/receipt?disposition=${disposition}`,
      options
    )
    // A first read can issue the PDF. Refresh availability without invalidating metrics or periods.
    receiptRevision += 1
    receiptListeners.forEach((listener) => listener())
    return blob
  },
}
