import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { api, endpoints, billFileUrl } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import SearchSelect from '../components/SearchSelect'
import StatementModal from '../components/StatementModal'
import CreateVendorModal from '../components/CreateVendorModal'
import axios from 'axios'
import { compressImage, describeUploadError, formatMB } from '../utils/imageCompress'
import { uploadInChunks, HARD_MAX } from '../utils/chunkUpload'
import type { Expense, Option } from '../types'

const fmtINR = (n: number | string | null) =>
  '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const fmtDate = (s: string | null) => {
  if (!s) return '—'
  const d = new Date(s)
  return isNaN(d.getTime()) ? s : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}

const fileSize = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`

const buildAtLabel = (() => {
  const iso = typeof __APP_BUILD_AT__ === 'string' ? __APP_BUILD_AT__ : null
  if (!iso) return null
  try {
    return new Date(iso).toLocaleString('en-IN', {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    })
  } catch {
    return null
  }
})()

const initials = (s?: string) =>
  (s || '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?'

const catBadge = (s?: string) => {
  const w = (s || '').trim().split(/\s+/).filter(Boolean)
  return ((w[0]?.[0] || '') + (w[1]?.[0] || w[0]?.[1] || '')).toUpperCase() || '₹'
}

const statusMeta = (status: string): { label: string; cls: string; dot: string } => {
  switch (status) {
    case 'submitted':
      return { label: 'Pending Approval', cls: 'bg-amber-50 text-amber-700 ring-amber-200', dot: 'bg-amber-500' }
    case 'approved':
      return { label: 'Approved', cls: 'bg-blue-50 text-blue-700 ring-blue-200', dot: 'bg-blue-500' }
    case 'PostedToSAP':
      return { label: 'Invoiced', cls: 'bg-indigo-50 text-indigo-700 ring-indigo-200', dot: 'bg-indigo-500' }
    case 'paid':
      return { label: 'Paid', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200', dot: 'bg-emerald-500' }
    case 'rejected':
      return { label: 'Rejected', cls: 'bg-rose-50 text-rose-700 ring-rose-200', dot: 'bg-rose-500' }
    default:
      return { label: status || '—', cls: 'bg-slate-50 text-slate-600 ring-slate-200', dot: 'bg-slate-400' }
  }
}

const TABS = [
  { key: 'all', label: 'All' },
  { key: 'pending', label: 'Pending' },
  { key: 'approved', label: 'Approved' },
  { key: 'paid', label: 'Paid' },
  { key: 'rejected', label: 'Rejected' },
] as const

type Tab = (typeof TABS)[number]['key']

type PayTo = 'vendor' | 'employee' | 'petty_cash'

const emptyForm = {
  category: '',
  category_gl_code: '',
  payTo: 'vendor' as PayTo,
  vendor: '',
  vendor_card_code: '',
  employee_name: '',
  employee_source: '',
  employee_ref_id: '',
  amount: '',
  bill_date: '',
  bill_description: '',
  remarks: '',
}

type Upload = {
  id: string
  name: string
  size: number
  isImg: boolean
  previewUrl: string
  status: 'uploading' | 'done' | 'error'
  progress: number
  serverName?: string
  error?: string
  file?: File
  existing?: boolean
}

type VendorRequest = {
  id: number
  vendor_name: string
  status: string
  sap_card_code: string | null
  review_notes: string | null
  [k: string]: unknown
}

const genId = () => Math.random().toString(36).slice(2) + Date.now().toString(36)

const reapplyErr = (err: unknown, isEdit = false): string => {
  if (axios.isAxiosError(err) && err.response?.status === 409) {
    return isEdit
      ? 'This expense was approved or rejected meanwhile — refresh to see its latest status.'
      : 'This expense is no longer rejected — refresh to see its latest status.'
  }
  return describeUploadError(err)
}

const readAsDataURL = (f: File) =>
  new Promise<string>((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(typeof r.result === 'string' ? r.result : '')
    r.onerror = () => resolve('')
    r.readAsDataURL(f)
  })

export default function Expenses() {
  const { concern, logout } = useAuth()
  const [rows, setRows] = useState<Expense[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<Tab>('all')
  const [showForm, setShowForm] = useState(false)
  const [reapplyId, setReapplyId] = useState<number | null>(null)
  // 'reapply' = fix a rejected expense; 'edit' = change one still pending approval.
  const [formMode, setFormMode] = useState<'reapply' | 'edit'>('reapply')
  const isEdit = reapplyId != null && formMode === 'edit'
  const targetEndpoint = () =>
    reapplyId == null ? endpoints.expenses : isEdit ? endpoints.expenseEdit(reapplyId) : endpoints.expenseReapply(reapplyId)
  // In edit mode the bills already on the expense stay on the server — only send new ones.
  const newBillNames = (list: Upload[]) =>
    list.filter((u) => u.status === 'done' && !(isEdit && u.existing)).map((u) => u.serverName).filter(Boolean) as string[]
  const [form, setForm] = useState({ ...emptyForm })
  const [uploads, setUploads] = useState<Upload[]>([])
  const uploadsRef = useRef<Upload[]>([])
  useEffect(() => {
    uploadsRef.current = uploads
  }, [uploads])
  const [dragOver, setDragOver] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; msg: string } | null>(null)
  const [showStatement, setShowStatement] = useState(false)
  const [showLogout, setShowLogout] = useState(false)
  const [showVendorModal, setShowVendorModal] = useState(false)
  const [vendorRequests, setVendorRequests] = useState<VendorRequest[]>([])
  const [editVendorRequest, setEditVendorRequest] = useState<VendorRequest | null>(null)
  const [billsView, setBillsView] = useState<{ id: number; loading: boolean; bills: { name: string; url: string; isImg: boolean; isPdf: boolean }[] } | null>(null)

  const setField = (k: keyof typeof emptyForm, v: string) => setForm((f) => ({ ...f, [k]: v }))

  const load = useCallback(async () => {
    if (!concern) return
    setLoading(true)
    try {
      const { data } = await api.get(endpoints.expenses, {
        params: { submitted_by_user_id: concern.mobile, limit: 200 },
      })
      setRows(data?.data || [])
    } catch {
      setToast({ kind: 'err', msg: 'Failed to load your expenses' })
    } finally {
      setLoading(false)
    }
  }, [concern])

  const loadVendorRequests = useCallback(async () => {
    if (!concern) return
    try {
      const { data } = await api.get(endpoints.vendorRequestsMine, {
        params: { userId: concern.mobile, by: concern.name },
      })
      setVendorRequests(data?.requests || [])
    } catch {
      setVendorRequests([])
    }
  }, [concern])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (showForm) void loadVendorRequests()
  }, [showForm, loadVendorRequests])

  useEffect(() => {
    if (!toast) return
    const t = window.setTimeout(() => setToast(null), 3500)
    return () => window.clearTimeout(t)
  }, [toast])

  const [brokenPreviews, setBrokenPreviews] = useState<Set<string>>(new Set())

  const fetchCategoryOptions = useCallback(async (q: string): Promise<Option[]> => {
    const { data } = await api.get(endpoints.categories, { params: q ? { search: q } : {} })
    return (data?.data || []).map((c: { id: string; name: string; gl_code: string }) => ({
      key: c.id,
      label: c.name,
      raw: c,
    }))
  }, [])

  const fetchVendorOptions = useCallback(async (q: string): Promise<Option[]> => {
    const { data } = await api.get(endpoints.vendors, { params: q ? { search: q } : {} })
    return (data?.data || []).map((v: { id: string; vendor_name: string; card_code: string }) => ({
      key: v.id,
      label: v.vendor_name,
      sub: v.card_code,
      raw: v,
    }))
  }, [])

  const fetchEmployeeOptions = useCallback(async (q: string): Promise<Option[]> => {
    const { data } = await api.get(endpoints.employeeList, { params: q ? { search: q } : {} })
    return (data?.data || []).map((e: { id: string | number; source: string; employee_name: string; department?: string; mobile_no?: string }) => ({
      key: `${e.source}:${e.id}`,
      label: e.employee_name,
      sub: [e.department, e.mobile_no].filter(Boolean).join(' · '),
      raw: e,
    }))
  }, [])

  const filtered = useMemo(() => {
    if (tab === 'all') return rows
    if (tab === 'pending') return rows.filter((r) => r.status === 'submitted')
    if (tab === 'paid') return rows.filter((r) => r.status === 'paid')
    if (tab === 'rejected') return rows.filter((r) => r.status === 'rejected')
    return rows.filter((r) => r.status && r.status !== 'submitted' && r.status !== 'rejected' && r.status !== 'paid')
  }, [rows, tab])

  const counts = useMemo(
    () => ({
      all: rows.length,
      pending: rows.filter((r) => r.status === 'submitted').length,
      approved: rows.filter((r) => r.status && r.status !== 'submitted' && r.status !== 'rejected' && r.status !== 'paid').length,
      paid: rows.filter((r) => r.status === 'paid').length,
      rejected: rows.filter((r) => r.status === 'rejected').length,
    }),
    [rows],
  )

  const wallet = useMemo(() => {
    let total = 0
    let pending = 0
    let progress = 0
    let paid = 0
    for (const r of rows) {
      const a = Number(r.amount || 0)
      total += a
      if (r.status === 'submitted') pending += a
      else if (r.status === 'paid') paid += a
      else if (r.status !== 'rejected') progress += a
    }
    return { total, pending, progress, paid }
  }, [rows])

  const startUpload = (id: string, file: File, isImg: boolean) => {
    void (async () => {
      try {
        const toSend = isImg ? await compressImage(file) : file
        const serverName = await uploadInChunks(toSend, (fraction) => {
          const pct = Math.max(1, Math.min(100, Math.round(fraction * 100)))
          setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, progress: pct } : u)))
        }, 'expense_portal')
        setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'done', progress: 100, serverName } : u)))
      } catch (err) {
        setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'error', error: describeUploadError(err, file.size) } : u)))
      }
    })()
  }

  const addFiles = (list: FileList | null) => {
    if (!list) return
    const current = uploadsRef.current
    const additions: Upload[] = []
    for (const f of Array.from(list)) {
      if (current.length + additions.length >= 200) {
        setToast({ kind: 'err', msg: 'You can attach up to 200 files.' })
        break
      }
      if (f.size > HARD_MAX) {
        setToast({ kind: 'err', msg: `“${f.name}” is ${formatMB(f.size)} MB — over the ${Math.round(HARD_MAX / (1024 * 1024))} MB limit.` })
        continue
      }
      if ([...current, ...additions].some((x) => x.name === f.name && x.size === f.size)) continue
      const isImg = f.type.startsWith('image/')
      additions.push({ id: genId(), name: f.name, size: f.size, isImg, previewUrl: '', status: 'uploading', progress: 0, file: f })
    }
    if (!additions.length) return
    setUploads((prev) => [...prev, ...additions].slice(0, 200))
    for (const item of additions) {
      if (item.file && item.isImg) {
        void readAsDataURL(item.file).then((url) =>
          setUploads((prev) => prev.map((u) => (u.id === item.id ? { ...u, previewUrl: url } : u))),
        )
      }
      if (item.file) startUpload(item.id, item.file, item.isImg)
    }
  }

  const retryUpload = (id: string) => {
    const item = uploadsRef.current.find((u) => u.id === id)
    if (!item?.file) return
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'uploading', progress: 0, error: undefined } : u)))
    startUpload(id, item.file, item.isImg)
  }

  const removeFile = (id: string) => setUploads((prev) => prev.filter((u) => u.id !== id))

  const resetForm = () => {
    setForm({ ...emptyForm })
    setUploads([])
    setBrokenPreviews(new Set())
    setReapplyId(null)
  }

  const closeForm = () => {
    if (submitting) return
    setShowForm(false)
    resetForm()
  }

  const openReapply = (r: Expense, mode: 'reapply' | 'edit' = 'reapply') => {
    setFormMode(mode)
    const payTo: PayTo =
      r.pay_to_type === 'employee' || r.pay_to_type === 'petty_cash' ? r.pay_to_type : 'vendor'
    setForm({
      category: r.category || '',
      category_gl_code: String(r.gl_code ?? ''),
      payTo,
      vendor: r.vendor || '',
      vendor_card_code: String(r.vendor_card_code ?? ''),
      employee_name: r.employee_name || '',
      employee_source: String(r.employee_source ?? ''),
      employee_ref_id: String(r.employee_ref_id ?? ''),
      amount: r.amount != null ? String(r.amount) : '',
      bill_date: (r.bill_date || '').slice(0, 10),
      bill_description: r.bill_description || '',
      remarks: r.remarks || r.bill_description || '',
    })
    setBrokenPreviews(new Set())
    setReapplyId(r.id)
    setShowForm(true)

    void (async () => {
      try {
        const { data } = await api.get(`${endpoints.expenses}/${r.id}`)
        const bills = (data?.data?.bills || []) as { bill_image_path?: string | null; billImageUrl?: string | null }[]
        const existing: Upload[] = bills
          .filter((b): b is { bill_image_path: string; billImageUrl?: string | null } => !!b.bill_image_path)
          .map((b) => {
            const path = b.bill_image_path
            const name = path.split('/').pop() || path
            const isImg = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(name)
            return {
              id: genId(),
              name,
              size: 0,
              isImg,
              previewUrl: isImg ? billFileUrl(b.billImageUrl) || '' : '',
              status: 'done' as const,
              progress: 100,
              serverName: path,
              existing: true,
            }
          })
        if (existing.length) setUploads(existing)
      } catch {
        /* existing bills are optional — reapply still works with new files */
      }
    })()
  }

  // Open the all-bills modal: fetch the full expense so EVERY attached bill shows,
  // not just the primary one.
  const openBills = (r: Expense) => {
    setBillsView({ id: r.id, loading: true, bills: [] })
    void (async () => {
      try {
        const { data } = await api.get(`${endpoints.expenses}/${r.id}`)
        const raw = (data?.data?.bills || []) as { bill_image_path?: string | null; billImageUrl?: string | null }[]
        const bills = raw
          .filter((b) => !!b.bill_image_path)
          .map((b) => {
            const path = b.bill_image_path as string
            const name = path.split('/').pop() || path
            return {
              name,
              url: billFileUrl(b.billImageUrl) || '',
              isImg: /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(name),
              isPdf: /\.pdf$/i.test(name),
            }
          })
          .filter((b) => b.url)
        setBillsView({ id: r.id, loading: false, bills })
      } catch {
        setBillsView({ id: r.id, loading: false, bills: [] })
      }
    })()
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!concern) return setToast({ kind: 'err', msg: 'Session expired — please log in again.' })

    if (form.payTo === 'petty_cash') {
      if (!form.amount || Number(form.amount) <= 0) return setToast({ kind: 'err', msg: 'Enter a valid amount' })
      if (!form.remarks.trim()) return setToast({ kind: 'err', msg: 'Enter a reason for the petty cash' })
      if (uploads.some((u) => u.status === 'uploading'))
        return setToast({ kind: 'err', msg: 'Please wait for the file upload to finish.' })
      if (uploads.some((u) => u.status === 'error'))
        return setToast({ kind: 'err', msg: 'A file failed to upload — retry or remove it before submitting.' })

      setSubmitting(true)
      try {
        const fd = new FormData()
        fd.append('submitted_by', concern.name)
        fd.append('submitted_by_user_id', concern.mobile)
        fd.append('pay_to_type', 'petty_cash')
        fd.append('category', 'Petty Cash')
        fd.append('amount', form.amount)
        fd.append('bill_date', new Date().toISOString().split('T')[0])
        fd.append('bill_description', form.remarks)
        fd.append('remarks', form.remarks)

        const pettyPreUploaded = newBillNames(uploads)
        if (pettyPreUploaded.length) fd.append('preUploadedBills', JSON.stringify(pettyPreUploaded))

        await api.post(
          targetEndpoint(),
          fd,
          { headers: { 'Content-Type': 'multipart/form-data' } },
        )
        setToast({ kind: 'ok', msg: isEdit ? 'Expense updated — still waiting for approval' : reapplyId ? 'Resubmitted for approval' : 'Petty cash request submitted for approval' })
        setShowForm(false)
        resetForm()
        void load()
      } catch (err) {
        setToast({ kind: 'err', msg: reapplyErr(err, isEdit) })
      } finally {
        setSubmitting(false)
      }
      return
    }

    if (!form.category) return setToast({ kind: 'err', msg: 'Select a category' })
    if (!form.amount || Number(form.amount) <= 0) return setToast({ kind: 'err', msg: 'Enter a valid amount' })
    if (!form.bill_date) return setToast({ kind: 'err', msg: 'Select the bill date' })
    if (form.payTo === 'employee' && !form.employee_ref_id) return setToast({ kind: 'err', msg: 'Select an employee to reimburse' })
    if (form.payTo === 'vendor' && !(form.vendor && form.vendor_card_code))
      return setToast({ kind: 'err', msg: "Select the vendor — a vendor expense can't be submitted without one" })

    const done = uploads.filter((u) => u.status === 'done')
    if (uploads.some((u) => u.status === 'uploading'))
      return setToast({ kind: 'err', msg: 'Please wait for the file upload to finish.' })
    if (uploads.some((u) => u.status === 'error'))
      return setToast({ kind: 'err', msg: 'A file failed to upload — retry or remove it before submitting.' })
    if (!done.length && !form.remarks.trim())
      return setToast({ kind: 'err', msg: 'Attach a bill, or add remarks if there is no bill' })

    setSubmitting(true)
    try {
      const fd = new FormData()
      fd.append('submitted_by', concern.name)
      fd.append('submitted_by_user_id', concern.mobile)
      fd.append('category', form.category)
      fd.append('gl_code', form.category_gl_code || '')
      fd.append('pay_to_type', form.payTo)
      if (form.payTo === 'employee') {
        fd.append('employee_name', form.employee_name || '')
        fd.append('employee_source', form.employee_source || '')
        fd.append('employee_ref_id', form.employee_ref_id || '')
        if (form.vendor_card_code) {
          fd.append('vendor', form.vendor || '')
          fd.append('vendor_card_code', form.vendor_card_code)
          fd.append('reimburse_claim_itc', '1')
        }
      } else {
        fd.append('vendor', form.vendor || '')
        fd.append('vendor_card_code', form.vendor_card_code || '')
      }
      fd.append('amount', form.amount)
      fd.append('bill_date', form.bill_date)
      fd.append('bill_description', form.remarks || '')
      fd.append('remarks', form.remarks || '')

      const preUploaded = newBillNames(done)
      if (preUploaded.length) fd.append('preUploadedBills', JSON.stringify(preUploaded))

      await api.post(
        targetEndpoint(),
        fd,
        { headers: { 'Content-Type': 'multipart/form-data' } },
      )
      setToast({ kind: 'ok', msg: isEdit ? 'Expense updated — still waiting for approval' : reapplyId ? 'Resubmitted for approval' : 'Expense submitted for approval' })
      setShowForm(false)
      resetForm()
      void load()
    } catch (err) {
      setToast({ kind: 'err', msg: reapplyErr(err, isEdit) })
    } finally {
      setSubmitting(false)
    }
  }

  const fileUploader = (
    <div
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={(e) => { e.preventDefault(); setDragOver(false) }}
      onDrop={(e) => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files) }}
      className={`rounded-2xl border-2 border-dashed px-4 py-5 text-center transition ${
        dragOver
          ? 'border-indigo-400 bg-indigo-50'
          : uploads.length
            ? 'border-emerald-300 bg-emerald-50/50'
            : 'border-slate-300 bg-slate-50/70'
      }`}
    >
      <input
        id="ep-files"
        type="file"
        multiple
        accept="image/*,.pdf"
        onChange={(e) => { addFiles(e.target.files); e.target.value = '' }}
        className="hidden"
      />
      <div className="flex flex-col items-center gap-2">
        <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 ring-1 ring-indigo-100">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 16V4m0 0L8 8m4-4l4 4M5 20h14" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </span>
        <div className="text-[13px] text-slate-600">
          <label htmlFor="ep-files" className="cursor-pointer font-semibold text-indigo-600 hover:underline">Browse files</label>
          <span className="text-slate-400"> or drag &amp; drop</span>
        </div>
        <div className="text-[11px] text-slate-400">Images or PDF · up to 200 files · 25 MB each</div>
        {uploads.length > 0 && (
          <div className="mt-0.5 flex items-center gap-1.5 text-[12px] font-semibold text-emerald-600">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            {uploads.length} file{uploads.length > 1 ? 's' : ''} attached · tap to add more
          </div>
        )}
      </div>
    </div>
  )

  const uploadList = uploads.length > 0 && (
    <>
    <div className="mt-3 mb-1.5 text-[12px] font-semibold text-slate-600">Attached ({uploads.length})</div>
    <div className="grid grid-cols-3 gap-2.5">
      {uploads.map((u) => {
        const showImg = u.isImg && u.previewUrl && !brokenPreviews.has(u.id)
        return (
        <div key={u.id} className="group/file relative overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
          {showImg ? (
            <img
              src={u.previewUrl}
              alt={u.name}
              className="h-20 w-full object-cover"
              onError={() => setBrokenPreviews((s) => new Set(s).add(u.id))}
            />
          ) : (
            <div className="flex h-20 flex-col items-center justify-center gap-1 text-slate-400">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M7 3h7l5 5v11a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2z" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className="text-[10px] font-semibold">{u.isImg ? 'IMAGE' : 'PDF'}</span>
            </div>
          )}

          {u.status === 'uploading' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-slate-900/55">
              <span className="text-[15px] font-bold tabular-nums text-white">{u.progress}%</span>
              <span className="text-[9px] font-semibold uppercase tracking-wide text-white/80">Uploading</span>
              <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/25">
                <div className="h-full bg-indigo-400 transition-all duration-200" style={{ width: `${u.progress}%` }} />
              </div>
            </div>
          )}

          {u.status === 'done' && (
            <div className="absolute left-1 top-1 flex items-center gap-0.5 rounded-full bg-emerald-500 py-0.5 pl-1 pr-1.5 text-white shadow">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className="text-[9px] font-bold">Uploaded</span>
            </div>
          )}

          {u.status === 'error' && (
            <button
              type="button"
              onClick={() => retryUpload(u.id)}
              className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-rose-600/85 text-white"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className="text-[10px] font-bold">Failed · Retry</span>
            </button>
          )}

          {!u.existing && (
          <button
            type="button"
            onClick={() => removeFile(u.id)}
            className="absolute right-1 top-1 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-slate-900/70 text-white shadow transition hover:bg-rose-600"
            aria-label="Remove file"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" /></svg>
          </button>
          )}
          <div className="truncate bg-white/95 px-1.5 py-1 text-[10px] text-slate-500">{u.name} · {fileSize(u.size)}</div>
        </div>
        )
      })}
    </div>
    </>
  )

  return (
    <div className="min-h-dvh gradient-mesh">
      <header className="sticky top-0 z-20 glass border-b border-slate-200/70">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 lg:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl gradient-brand text-white shadow-brand">
              <Logo className="h-[18px] w-[18px]" />
            </div>
            <div className="leading-tight">
              <div className="text-[15px] font-bold tracking-tight text-slate-900">Expense Portal</div>
              <div className="flex items-center gap-1.5 text-[12px] text-slate-500">
                Chesa Dental Care
                {buildAtLabel && (
                  <span className="rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-400">v {buildAtLabel}</span>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <div className="hidden items-center gap-2.5 rounded-full border border-slate-200 bg-white/70 py-1 pl-1 pr-3.5 sm:flex">
              <span className="flex h-8 w-8 items-center justify-center rounded-full gradient-brand text-[12px] font-bold text-white">
                {initials(concern?.name)}
              </span>
              <div className="leading-tight">
                <div className="text-[12.5px] font-semibold text-slate-900">{concern?.name}</div>
                <div className="text-[11px] capitalize text-slate-500">{concern?.role || 'Concern person'}</div>
              </div>
            </div>
            <button
              onClick={() => setShowLogout(true)}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-[13px] font-semibold text-slate-600 transition hover:bg-slate-50 active:scale-95"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pb-28 pt-5 lg:px-6 lg:pb-12">
        <div className="lg:grid lg:grid-cols-[348px_1fr] lg:items-start lg:gap-6">
          <aside className="space-y-4 lg:sticky lg:top-24">
            <div className="relative overflow-hidden rounded-3xl gradient-brand p-6 text-white shadow-brand animate-rise">
              <div className="pointer-events-none absolute -right-10 -top-12 h-44 w-44 rounded-full bg-white/10 blur-2xl" />
              <div className="pointer-events-none absolute -bottom-16 -left-10 h-44 w-44 rounded-full bg-violet-300/20 blur-2xl" />
              <div className="relative">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-indigo-100">
                    <WalletIcon className="h-[18px] w-[18px]" />
                    <span className="text-[13px] font-medium">Total expenses</span>
                  </div>
                  <button
                    onClick={() => setShowStatement(true)}
                    className="flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-[12px] font-semibold ring-1 ring-white/15 transition hover:bg-white/25"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3v12m0 0l-4-4m4 4l4-4M5 21h14" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    Statement
                  </button>
                </div>
                <div className="mt-3 text-[34px] font-extrabold leading-none tnum">{fmtINR(wallet.total)}</div>
                <div className="mt-2 text-[12.5px] text-indigo-100/80">
                  {rows.length} expense{rows.length === 1 ? '' : 's'} · {fmtINR(wallet.paid)} paid back
                </div>
                <div className="mt-5 grid grid-cols-3 gap-2.5">
                  <div className="rounded-2xl bg-white/10 p-3 ring-1 ring-white/10">
                    <div className="text-[10.5px] text-indigo-100">Pending</div>
                    <div className="mt-0.5 text-[15px] font-bold tnum">{fmtINR(wallet.pending)}</div>
                  </div>
                  <div className="rounded-2xl bg-white/10 p-3 ring-1 ring-white/10">
                    <div className="text-[10.5px] text-indigo-100">In progress</div>
                    <div className="mt-0.5 text-[15px] font-bold tnum">{fmtINR(wallet.progress)}</div>
                  </div>
                  <div className="rounded-2xl bg-emerald-400/20 p-3 ring-1 ring-emerald-300/30">
                    <div className="flex items-center gap-1 text-[10.5px] text-emerald-50">
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                      Paid
                    </div>
                    <div className="mt-0.5 text-[15px] font-bold tnum text-white">{fmtINR(wallet.paid)}</div>
                  </div>
                </div>
              </div>
            </div>

            <button
              onClick={() => setShowForm(true)}
              className="hidden w-full items-center justify-center gap-2 rounded-2xl gradient-brand py-3.5 text-[15px] font-semibold text-white shadow-brand transition hover:brightness-105 active:scale-[0.99] lg:flex"
            >
              <PlusIcon className="h-[18px] w-[18px]" />
              New Expense
            </button>

            <div className="hidden rounded-2xl border border-slate-200/70 bg-white p-4 shadow-card lg:block">
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 ring-1 ring-indigo-100">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" strokeLinecap="round" /></svg>
                </span>
                <p className="text-[12.5px] leading-relaxed text-slate-500">
                  Attach the bill image or PDF for faster approval. No bill? Add a short remark explaining the expense.
                </p>
              </div>
            </div>
          </aside>

          <section className="mt-5 lg:mt-0">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[15px] font-bold tracking-tight text-slate-900">Your expenses</h2>
              <span className="text-[12px] font-medium text-slate-400">{filtered.length} shown</span>
            </div>

            <div className="mt-3 flex gap-1 overflow-x-auto rounded-2xl border border-slate-200/70 bg-white/70 p-1 shadow-card">
              {TABS.map((t) => {
                const active = tab === t.key
                const n = counts[t.key]
                return (
                  <button
                    key={t.key}
                    onClick={() => setTab(t.key)}
                    className={`flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-semibold transition ${
                      active ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800'
                    }`}
                  >
                    {t.label}
                    <span
                      className={`min-w-[18px] rounded-full px-1.5 py-px text-center text-[10.5px] font-bold tnum ${
                        active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {n}
                    </span>
                  </button>
                )
              })}
            </div>

            <div className="mt-3 space-y-3">
              {loading ? (
                [0, 1, 2].map((i) => (
                  <div key={i} className="rounded-2xl border border-slate-200/70 bg-white p-4 shadow-card">
                    <div className="flex items-center gap-3">
                      <div className="h-11 w-11 shrink-0 rounded-xl skeleton" />
                      <div className="flex-1 space-y-2">
                        <div className="h-3.5 w-1/2 rounded skeleton" />
                        <div className="h-3 w-1/3 rounded skeleton" />
                      </div>
                      <div className="h-5 w-16 rounded skeleton" />
                    </div>
                  </div>
                ))
              ) : filtered.length === 0 ? (
                <div className="rounded-3xl border border-dashed border-slate-300 bg-white/60 p-12 text-center animate-fade">
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-500 ring-1 ring-indigo-100">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M7 3h7l5 5v11a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2z" strokeLinecap="round" strokeLinejoin="round" /><path d="M9 13h6M9 17h4" strokeLinecap="round" /></svg>
                  </div>
                  <div className="mt-4 text-[15px] font-semibold text-slate-900">
                    {tab === 'all' ? 'No expenses yet' : 'Nothing in this view'}
                  </div>
                  <div className="mt-1 text-[13px] text-slate-500">Submit your first bill to get started.</div>
                  <button
                    onClick={() => setShowForm(true)}
                    className="mt-5 inline-flex items-center gap-2 rounded-xl gradient-brand px-4 py-2.5 text-[13px] font-semibold text-white shadow-brand transition hover:brightness-105 active:scale-95"
                  >
                    <PlusIcon className="h-4 w-4" /> New Expense
                  </button>
                </div>
              ) : (
                filtered.map((r) => {
                  const meta = statusMeta(r.status)
                  return (
                    <div
                      key={r.id}
                      className="group rounded-2xl border border-slate-200/70 bg-white p-4 shadow-card transition hover:-translate-y-0.5 hover:shadow-card-lg animate-rise"
                    >
                      <div className="flex items-start gap-3">
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-50 to-violet-50 text-[12.5px] font-extrabold text-indigo-600 ring-1 ring-indigo-100">
                          {catBadge(r.category)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <div className="truncate text-[15px] font-semibold text-slate-900">{r.category}</div>
                            {/* type_label + paid_to come from the gateway (utils/expenseType.js) */}
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ring-1 ${
                              r.expense_type === 'petty_cash' ? 'bg-amber-50 text-amber-700 ring-amber-100'
                              : r.expense_type === 'employee' ? 'bg-emerald-50 text-emerald-700 ring-emerald-100'
                              : 'bg-indigo-50 text-indigo-700 ring-indigo-100'
                            }`}>{r.type_label || 'Vendor'}</span>
                          </div>
                          <div className="mt-0.5 truncate text-[13px] text-slate-500">{r.paid_to || '—'}</div>
                          {(r.bill_description || r.remarks) ? (
                            <div className="mt-0.5 truncate text-[12px] text-slate-400" title={r.bill_description || r.remarks || ''}>{r.bill_description || r.remarks}</div>
                          ) : null}
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-[17px] font-bold tnum text-slate-900">{fmtINR(r.amount)}</div>
                          <span className={`mt-1.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ${meta.cls}`}>
                            <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
                            {meta.label}
                          </span>
                        </div>
                      </div>
                      <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-[12px]">
                        <span className="tnum text-slate-400">#{r.id} · {fmtDate(r.bill_date)}</span>
                        {r.billImageUrl ? (
                          <button type="button" onClick={() => openBills(r)} className="inline-flex items-center gap-1 font-semibold text-indigo-600 hover:underline">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 3h7v7M21 3l-9 9M19 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                            View bills
                          </button>
                        ) : (
                          <span className="text-slate-400">No bill</span>
                        )}
                      </div>
                      {r.status === 'submitted' && (
                        <button
                          type="button"
                          onClick={() => openReapply(r, 'edit')}
                          className="mt-2.5 inline-flex items-center gap-1.5 rounded-xl bg-indigo-50 px-3 py-1.5 text-[12px] font-semibold text-indigo-700 ring-1 ring-indigo-100 transition hover:bg-indigo-100 active:scale-95"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4 12.5-12.5z" strokeLinecap="round" strokeLinejoin="round" /></svg>
                          Edit
                        </button>
                      )}
                      {r.status === 'rejected' && (
                        <div className="mt-2.5 rounded-xl bg-rose-50 px-3 py-2.5 text-[12px] text-rose-700 ring-1 ring-rose-100">
                          <div className="flex items-start gap-2">
                            <svg className="mt-0.5 h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" strokeLinecap="round" /></svg>
                            <span className="min-w-0 flex-1">
                              <span className="font-semibold">Rejected:</span>{' '}
                              {r.anju_rejected_reason || 'No reason was given — please review and reapply.'}
                              {Number(r.reapply_count) > 0 && (
                                <span className="ml-1.5 inline-flex items-center rounded-full bg-rose-100 px-1.5 py-px text-[10px] font-bold text-rose-600">
                                  Reapplied {Number(r.reapply_count)}×
                                </span>
                              )}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => openReapply(r)}
                            className="mt-2.5 inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3 py-1.5 text-[12px] font-semibold text-white shadow-[0_6px_18px_rgba(225,29,72,0.25)] transition hover:bg-rose-700 active:scale-95"
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" strokeLinecap="round" strokeLinejoin="round" /></svg>
                            Fix &amp; Reapply
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </section>
        </div>
      </main>

      <button
        onClick={() => setShowForm(true)}
        className="fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full gradient-brand px-6 py-3.5 text-[15px] font-semibold text-white shadow-brand transition active:scale-95 lg:hidden"
      >
        <PlusIcon className="h-[18px] w-[18px]" />
        New Expense
      </button>

      {showForm && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-slate-900/50 backdrop-blur-sm animate-fade sm:items-center"
          onClick={closeForm}
        >
          <div
            className="max-h-[94dvh] w-full overflow-hidden rounded-t-3xl bg-white shadow-card-lg animate-sheet sm:max-w-lg sm:rounded-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl gradient-brand text-white">
                  {reapplyId ? (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  ) : (
                    <PlusIcon className="h-[18px] w-[18px]" />
                  )}
                </span>
                <div className="leading-tight">
                  <h3 className="text-base font-bold text-slate-900">
                    {isEdit
                      ? `Edit expense #${reapplyId}`
                      : reapplyId
                      ? `Reapply expense #${reapplyId}`
                      : form.payTo === 'petty_cash' ? 'Petty Cash Request' : form.payTo === 'employee' ? 'New Reimbursement' : 'New Expense'}
                  </h3>
                  <p className="text-[12px] text-slate-500">
                    {isEdit
                      ? "Still pending approval — change details or add bills (attached bills can't be removed)"
                      : reapplyId
                      ? 'Fix the issue and resubmit for approval'
                      : form.payTo === 'petty_cash' ? 'Request petty cash funding — sent for approval' : form.payTo === 'employee' ? 'Reimburse an employee — sent for approval' : 'Submit a bill for approval'}
                  </p>
                </div>
              </div>
              <button onClick={closeForm} className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" /></svg>
              </button>
            </div>
            {!reapplyId && (
            <div className="flex border-b border-slate-100">
              {([
                { key: 'vendor', label: 'Expense' },
                { key: 'employee', label: 'Reimbursement' },
                { key: 'petty_cash', label: 'Petty Cash' },
              ] as { key: PayTo; label: string }[]).map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      payTo: t.key,
                      vendor: '',
                      vendor_card_code: '',
                      employee_name: '',
                      employee_source: '',
                      employee_ref_id: '',
                    }))
                  }
                  className={`flex-1 py-2.5 text-[13px] font-bold transition ${
                    form.payTo === t.key
                      ? 'border-b-2 border-indigo-600 text-indigo-600'
                      : 'border-b-2 border-transparent text-slate-500 hover:text-slate-700'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            )}
            <form onSubmit={submit} className="flex max-h-[80dvh] flex-col">
              <div className="space-y-4 overflow-y-auto px-5 py-5">
                {form.payTo === 'petty_cash' ? (
                <>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Amount *</label>
                  <div className="flex items-center rounded-2xl border border-slate-300 bg-white px-3.5 transition focus-within:border-indigo-500 focus-within:ring-4 focus-within:ring-indigo-100">
                    <span className="text-[15px] font-semibold text-slate-400">₹</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.amount}
                      onChange={(e) => setField('amount', e.target.value)}
                      placeholder="0.00"
                      className="min-w-0 flex-1 border-none bg-transparent py-3 pl-2 text-[15px] tnum text-slate-900 outline-none placeholder:text-slate-300"
                    />
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Reason *</label>
                  <textarea
                    rows={3}
                    value={form.remarks}
                    onChange={(e) => setField('remarks', e.target.value)}
                    placeholder="What is this petty cash for?"
                    className="w-full resize-none rounded-2xl border border-slate-300 bg-white px-3.5 py-3 text-[15px] text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-4 focus:ring-indigo-100 placeholder:text-slate-300"
                  />
                </div>
                <div className="flex items-start gap-2 rounded-xl bg-indigo-50 px-3 py-2.5 text-[12px] text-indigo-700 ring-1 ring-indigo-100">
                  <svg className="mt-0.5 h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" strokeLinecap="round" /></svg>
                  <span>Cash will be released from the bank into the Tumukur Production Petty Cash box after approval.</span>
                </div>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Attach proof <span className="font-medium text-slate-400">(optional)</span></label>
                  {fileUploader}
                  {uploadList}
                </div>
                </>
                ) : (
                <>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Category *</label>
                  <SearchSelect
                    value={form.category}
                    placeholder="Search Ashva expense category"
                    fetchOptions={fetchCategoryOptions}
                    onSelect={(opt) =>
                      setForm((f) => ({
                        ...f,
                        category: opt ? opt.label : '',
                        category_gl_code: opt ? String(opt.raw.gl_code ?? '') : '',
                      }))
                    }
                  />
                </div>
                {form.payTo === 'vendor' ? (
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Vendor <span className="text-rose-500">*</span></label>
                  <SearchSelect
                    value={form.vendor}
                    placeholder="Search Ashva vendor"
                    fetchOptions={fetchVendorOptions}
                    onSelect={(opt) =>
                      setForm((f) => ({
                        ...f,
                        vendor: opt ? opt.label : '',
                        vendor_card_code: opt ? String(opt.raw.card_code ?? '') : '',
                      }))
                    }
                  />
                  <div className="mt-1.5 text-[12px] text-slate-500">
                    Can't find the vendor?{' '}
                    <button
                      type="button"
                      onClick={() => { setEditVendorRequest(null); setShowVendorModal(true) }}
                      className="inline-flex items-center gap-0.5 font-semibold text-indigo-600 hover:underline"
                    >
                      <PlusIcon className="h-3.5 w-3.5" />
                      Create vendor
                    </button>
                  </div>
                  {vendorRequests.length > 0 && (
                    <div className="mt-2 rounded-xl border border-slate-200 bg-slate-50/60 p-2.5">
                      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Your vendor requests</div>
                      <div className="space-y-1.5">
                        {vendorRequests.map((vr) => {
                          const hasCard = !!vr.sap_card_code
                          const pending = vr.status === 'pending'
                          const approved = vr.status === 'approved' && hasCard
                          // approved but no CardCode yet = SAP create still pending/failed → amber, not green
                          const processing = vr.status === 'approved' && !hasCard
                          const rejected = vr.status === 'rejected'
                          const pillCls = approved
                            ? 'bg-emerald-50 text-emerald-700 ring-emerald-200'
                            : rejected
                              ? 'bg-rose-50 text-rose-700 ring-rose-200'
                              : 'bg-amber-50 text-amber-700 ring-amber-200'
                          const pillLabel = approved
                            ? `SAP ${vr.sap_card_code}`
                            : rejected
                              ? 'Rejected'
                              : processing
                                ? 'Processing'
                                : 'Pending'
                          return (
                            <div key={vr.id} className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-slate-100">
                              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-slate-700">{vr.vendor_name}</span>
                              <span
                                title={rejected ? vr.review_notes || undefined : undefined}
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ring-1 ${pillCls}`}
                              >
                                {pillLabel}
                              </span>
                              {pending && (
                                <button
                                  type="button"
                                  onClick={() => { setEditVendorRequest(vr); setShowVendorModal(true) }}
                                  className="shrink-0 text-[11.5px] font-semibold text-indigo-600 hover:underline"
                                >
                                  Edit
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
                ) : (
                <>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Employee *</label>
                  <SearchSelect
                    value={form.employee_name}
                    placeholder="Search employee to reimburse"
                    fetchOptions={fetchEmployeeOptions}
                    onSelect={(opt) =>
                      setForm((f) => ({
                        ...f,
                        employee_name: opt ? opt.label : '',
                        employee_source: opt ? String(opt.raw.source ?? '') : '',
                        employee_ref_id: opt ? String(opt.raw.id ?? '') : '',
                      }))
                    }
                  />
                  <div className="mt-1.5 text-[12px] text-slate-500">Reimbursement is paid to the employee — no vendor.</div>
                </div>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">
                    Vendor paid on company's behalf <span className="font-medium text-slate-400">(optional)</span>
                  </label>
                  <SearchSelect
                    value={form.vendor}
                    placeholder="Search Ashva vendor"
                    fetchOptions={fetchVendorOptions}
                    onSelect={(opt) =>
                      setForm((f) => ({
                        ...f,
                        vendor: opt ? opt.label : '',
                        vendor_card_code: opt ? String(opt.raw.card_code ?? '') : '',
                      }))
                    }
                  />
                  <div className="mt-1.5 text-[12px] text-slate-500">
                    Leave empty for a normal reimbursement. Pick the vendor the employee paid only when it's a GST tax invoice in the company's name — this routes it to the ITC flow.
                  </div>
                </div>
                </>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Amount *</label>
                    <div className="flex items-center rounded-2xl border border-slate-300 bg-white px-3.5 transition focus-within:border-indigo-500 focus-within:ring-4 focus-within:ring-indigo-100">
                      <span className="text-[15px] font-semibold text-slate-400">₹</span>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={form.amount}
                        onChange={(e) => setField('amount', e.target.value)}
                        placeholder="0.00"
                        className="min-w-0 flex-1 border-none bg-transparent py-3 pl-2 text-[15px] tnum text-slate-900 outline-none placeholder:text-slate-300"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Bill date *</label>
                    <input
                      type="date"
                      value={form.bill_date}
                      onChange={(e) => setField('bill_date', e.target.value)}
                      className="w-full rounded-2xl border border-slate-300 bg-white px-3.5 py-3 text-[15px] text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-4 focus:ring-indigo-100"
                    />
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">
                    Remarks {uploads.length ? '' : <span className="font-medium text-slate-400">(required if no bill)</span>}
                  </label>
                  <textarea
                    rows={2}
                    value={form.remarks}
                    onChange={(e) => setField('remarks', e.target.value)}
                    placeholder="Justification — required when there is no bill"
                    className="w-full resize-none rounded-2xl border border-slate-300 bg-white px-3.5 py-3 text-[15px] text-slate-900 outline-none transition focus:border-indigo-500 focus:ring-4 focus:ring-indigo-100 placeholder:text-slate-300"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-slate-700">Bill files <span className="font-medium text-slate-400">(image / PDF · up to 200 · 25 MB each)</span></label>
                  {fileUploader}
                  {uploadList}
                </div>
                </>
                )}
              </div>
              <div className="flex gap-3 border-t border-slate-100 px-5 py-4">
                <button
                  type="button"
                  onClick={closeForm}
                  disabled={submitting}
                  className="flex-1 rounded-2xl border border-slate-200 py-3 text-[14px] font-semibold text-slate-600 transition hover:bg-slate-50 active:scale-[0.99]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || uploads.some((u) => u.status === 'uploading')}
                  className="flex flex-[2] items-center justify-center gap-2 rounded-2xl gradient-brand py-3 text-[14px] font-semibold text-white shadow-brand transition hover:brightness-105 active:scale-[0.99] disabled:opacity-50 disabled:shadow-none"
                >
                  {submitting ? <Spinner /> : null}
                  {uploads.some((u) => u.status === 'uploading')
                    ? 'Uploading…'
                    : submitting
                      ? (isEdit ? 'Saving…' : reapplyId ? 'Resubmitting…' : 'Submitting…')
                      : (isEdit ? 'Save Changes' : reapplyId ? 'Resubmit for Approval' : 'Submit for Approval')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showLogout && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-sm animate-fade"
          onClick={() => setShowLogout(false)}
        >
          <div className="w-full max-w-sm rounded-3xl bg-white p-6 shadow-card-lg animate-pop" onClick={(e) => e.stopPropagation()}>
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 ring-1 ring-rose-100">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </div>
            <h3 className="mt-4 text-center text-[17px] font-bold text-slate-900">Log out?</h3>
            <p className="mt-1 text-center text-[13px] text-slate-500">
              You’ll need to verify your mobile number with an OTP to sign back in.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setShowLogout(false)}
                className="flex-1 rounded-2xl border border-slate-200 py-3 text-[14px] font-semibold text-slate-600 transition hover:bg-slate-50 active:scale-[0.99]"
              >
                Cancel
              </button>
              <button
                onClick={logout}
                className="flex-1 rounded-2xl bg-rose-600 py-3 text-[14px] font-semibold text-white shadow-[0_8px_24px_rgba(225,29,72,0.30)] transition hover:bg-rose-700 active:scale-[0.99]"
              >
                Log out
              </button>
            </div>
          </div>
        </div>
      )}

      <StatementModal
        open={showStatement}
        onClose={() => setShowStatement(false)}
        rows={rows}
        concernName={concern?.name || ''}
      />

      <CreateVendorModal
        open={showVendorModal}
        editRequest={editVendorRequest}
        onClose={() => { setShowVendorModal(false); setEditVendorRequest(null) }}
        onSuccess={() => void loadVendorRequests()}
      />

      {billsView && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={() => setBillsView(null)}>
          <div className="max-h-[85vh] w-full max-w-3xl overflow-auto rounded-2xl bg-white p-5 shadow-card-lg" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-[15px] font-bold text-slate-900">Bills — expense #{billsView.id}{billsView.loading ? '' : ` (${billsView.bills.length})`}</h3>
              <button type="button" onClick={() => setBillsView(null)} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">✕</button>
            </div>
            {billsView.loading ? (
              <p className="text-[13px] text-slate-400">Loading bills…</p>
            ) : billsView.bills.length === 0 ? (
              <p className="text-[13px] text-slate-400">No bills attached.</p>
            ) : (
              <div className="flex flex-wrap gap-3">
                {billsView.bills.map((b, i) => (
                  <a key={i} href={b.url} target="_blank" rel="noreferrer" title={`Open ${b.name} in new tab`} className="block w-[140px]">
                    {b.isImg ? (
                      <img src={b.url} alt={b.name} className="h-[140px] w-[140px] rounded-lg border border-slate-200 object-cover" />
                    ) : (
                      <div className="flex h-[140px] w-[140px] flex-col items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-50 text-[12px] font-semibold text-slate-500">
                        <span className="text-[26px]">📄</span>
                        {b.isPdf ? 'PDF' : (b.name.split('.').pop() || 'FILE').toUpperCase()} #{i + 1}
                      </div>
                    )}
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {toast && (
        <div
          className={`fixed left-1/2 top-4 z-50 flex -translate-x-1/2 items-center gap-2 rounded-2xl px-4 py-3 text-[13px] font-semibold text-white shadow-card-lg animate-rise ${
            toast.kind === 'ok' ? 'bg-emerald-600' : 'bg-rose-600'
          }`}
        >
          {toast.kind === 'ok' ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" /></svg>
          )}
          {toast.msg}
        </div>
      )}
    </div>
  )
}

function Logo({ className = '' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M7 3h7l5 5v11a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2z" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9 12h6M9 16h6" strokeLinecap="round" />
    </svg>
  )
}
function WalletIcon({ className = '' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 9a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 9V7a2 2 0 012-2h12" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="17" cy="13" r="1.4" fill="currentColor" />
    </svg>
  )
}
function PlusIcon({ className = '' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M12 5v14M5 12h14" strokeLinecap="round" /></svg>
}
function Spinner() {
  return <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" className="opacity-25" /><path d="M21 12a9 9 0 00-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" /></svg>
}
