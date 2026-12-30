import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Download, FileSpreadsheet, RefreshCw, Search, Upload } from 'lucide-react';
import * as XLSX from 'xlsx';

const API = '/api';
type InvoiceItem = {
  id: string; rowNumber: number; valueA: string; valueE: string; valueF: string; valueG: string;
  matchedTime: string; matchedCod: string; exportedAt: string | null; exportedBy: string | null; exportedByName: string | null;
  batchId: string; fileName: string; headerA: string; headerE: string; headerF: string; headerG: string;
  uploadedAt: string; uploadedByName: string;
};
type InvoiceRow = { rowNumber: number; a: string; e: string; f: string; g: string };
const sheetToMatrix = (sheet: XLSX.WorkSheet): unknown[][] => {
  // Some TikTok exports have a stale !ref (for example A1:BR2 while populated cells continue through row 76).
  // Rebuild the true range from cell addresses so sheet_to_json does not silently drop those rows.
  const addresses = Object.keys(sheet).filter(address => /^[A-Z]+\d+$/.test(address));
  if (!addresses.length) return [];
  const coordinates = addresses.map(address => XLSX.utils.decode_cell(address));
  const range = {
    s: {
      r: Math.min(...coordinates.map(cell => cell.r)),
      c: Math.min(...coordinates.map(cell => cell.c))
    },
    e: {
      r: Math.max(...coordinates.map(cell => cell.r)),
      c: Math.max(...coordinates.map(cell => cell.c))
    }
  };
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: '',
    raw: false,
    range: XLSX.utils.encode_range(range)
  });
};
const cellText = (value: unknown) => String(value ?? '').trim();
const api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(API + path, { cache: 'no-store', credentials: 'include', headers: { 'Content-Type': 'application/json', ...init?.headers }, ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Không thể kết nối máy chủ.');
  }
  return response.status === 204 ? undefined as T : response.json();
};
const dateTime = (value: string) => new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(value));

export default function TikTokInvoicePage({ onError, onNotice }: { onError: (message: string) => void; onNotice: (message: string) => void }) {
  const [items, setItems] = useState<InvoiceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [matching, setMatching] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'pending' | 'exported'>('pending');
  const [page, setPage] = useState(1);

  const load = useCallback(async () => {
    try {
      const result = await api<{ items: InvoiceItem[] }>('/tiktok-invoice-queue');
      setItems(result.items);
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(timer);
  }, [load]);

  const importFile = async (file: File) => {
    setUploading(true);
    onError('');
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
      const first = workbook.SheetNames[0];
      if (!first || !workbook.Sheets[first]) throw new Error('File Excel không có sheet dữ liệu.');
      const matrix = sheetToMatrix(workbook.Sheets[first]);
      if (matrix.length < 2) throw new Error('File cần có một dòng tiêu đề và ít nhất một dòng đơn hàng.');
      const header = matrix[0] || [];
      const headers = {
        a: cellText(header[0]) || 'Cột A',
        e: cellText(header[4]) || 'Cột E',
        f: cellText(header[5]) || 'Cột F',
        g: cellText(header[6]) || 'Cột G'
      };
      const rows: InvoiceRow[] = matrix.slice(1).map((row, index) => ({
        rowNumber: index + 2, a: cellText(row[0]), e: cellText(row[4]), f: cellText(row[5]), g: cellText(row[6])
      })).filter(row => Boolean(row.a || row.e || row.f || row.g));
      if (!rows.length) throw new Error('Không tìm thấy dữ liệu trong các cột A, E, F, G.');
      const result = await api<{ imported: number }>('/tiktok-invoice-queue/import', {
        method: 'POST', body: JSON.stringify({ fileName: file.name, headers, rows })
      });
      await load();
      setPage(1);
      onNotice(`Đã tải lên ${result.imported} đơn TikTok vào danh sách dùng chung.`);
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setUploading(false);
    }
  };

  const matchCodFile = async (file: File) => {
    setMatching(true);
    onError('');
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
      const first = workbook.SheetNames[0];
      if (!first || !workbook.Sheets[first]) throw new Error('File Excel không có sheet dữ liệu.');
      const matrix = sheetToMatrix(workbook.Sheets[first]);
      const entries = matrix.map(row => ({ code: cellText(row[0]), time: cellText(row[2]), cod: cellText(row[5]) })).filter(entry => entry.code);
      if (!entries.length) throw new Error('Không tìm thấy mã đơn ở cột A.');
      const result = await api<{ matchedRows: number; lookupRows: number }>('/tiktok-invoice-queue/match-cod', {
        method: 'POST', body: JSON.stringify({ fileName: file.name, entries })
      });
      await load();
      onNotice(`Đối chiếu xong: cập nhật thời gian và COD cho ${result.matchedRows} đơn khớp trên web.`);
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setMatching(false);
    }
  };

  const setExported = async (item: InvoiceItem, exported: boolean) => {
    setBusyId(item.id);
    onError('');
    try {
      await api(`/tiktok-invoice-queue/${item.id}/status`, { method: 'PATCH', body: JSON.stringify({ exported }) });
      await load();
      onNotice(exported ? 'Đã ghi nhận đơn xuất hóa đơn.' : 'Đã chuyển đơn về trạng thái chưa xuất hóa đơn.');
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setBusyId('');
    }
  };

  const downloadAll = () => {
    onError('');
    if (!items.length) {
      onNotice('Danh sách hiện chưa có đơn TikTok để tải xuống.');
      return;
    }
    try {
      const rows = items.map((item, index) => [
        index + 1,
        item.valueA,
        item.valueE,
        item.valueF,
        item.valueG,
        item.matchedTime,
        item.matchedCod,
        item.exportedAt ? 'Đã xuất' : 'Chưa xuất',
        item.exportedByName || '',
        item.exportedAt ? dateTime(item.exportedAt) : '',
        item.fileName,
        item.rowNumber,
        item.uploadedByName,
        dateTime(item.uploadedAt)
      ]);
      const worksheet = XLSX.utils.aoa_to_sheet([
        ['STT', 'Mã đơn', 'Seller SKU (cột E)', 'Product Name (cột F)', 'Quantity (cột G)', 'Thời gian (cột C đối chiếu)', 'COD (cột F đối chiếu)', 'Trạng thái hóa đơn', 'Người xuất hóa đơn', 'Thời điểm xuất hóa đơn', 'File nguồn', 'Dòng trong file nguồn', 'Người tải file', 'Thời điểm tải file'],
        ...rows
      ]);
      worksheet['!cols'] = [
        { wch: 7 }, { wch: 24 }, { wch: 22 }, { wch: 48 }, { wch: 14 }, { wch: 24 }, { wch: 18 },
        { wch: 20 }, { wch: 24 }, { wch: 24 }, { wch: 32 }, { wch: 18 }, { wch: 24 }, { wch: 24 }
      ];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Đơn hàng TikTok');
      XLSX.writeFile(workbook, 'don-hang-tiktok-' + new Date().toISOString().slice(0, 10) + '.xlsx');
      onNotice('Đã tải xuống Excel gồm ' + items.length + ' đơn TikTok.');
    } catch (error) {
      onError((error as Error).message || 'Không thể tạo file Excel.');
    }
  };

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('vi');
    return items.filter(item => {
      const statusMatch = filter === 'all' || (filter === 'exported' ? Boolean(item.exportedAt) : !item.exportedAt);
      const searchMatch = !needle || [item.valueA, item.valueE, item.valueF, item.valueG, item.matchedTime, item.matchedCod, item.fileName].some(value => value.toLocaleLowerCase('vi').includes(needle));
      return statusMatch && searchMatch;
    });
  }, [items, query, filter]);

  const pendingCount = items.filter(item => !item.exportedAt).length;
  const exportedCount = items.length - pendingCount;
  const head = items[0];
  const pageSize = 100;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visibleItems = filtered.slice((page - 1) * pageSize, page * pageSize);

  return (
    <section className="panel tiktok-invoice-page">
      <div className="panel-head">
        <div>
          <h2><FileSpreadsheet size={19} /> Xuất hóa đơn TikTok</h2>
          <p>Tải file Excel lên danh sách dùng chung. Hiển thị dữ liệu ở cột A, E, F, G.</p>
        </div>
        <button type="button" className="btn-secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} /> Làm mới</button>
      </div>

      <div className="tiktok-invoice-toolbar">
        <label className="btn-primary tiktok-invoice-upload">
          <Upload size={16} /> {uploading ? 'Đang tải lên…' : 'Tải file Excel'}
          <input type="file" accept=".xlsx,.xls" disabled={uploading} onChange={event => { const file = event.currentTarget.files?.[0]; if (file) void importFile(file); event.currentTarget.value = ''; }} />
        </label>
        <label className="btn-secondary tiktok-invoice-upload">
          <FileSpreadsheet size={16} /> {matching ? 'Đang đối chiếu…' : 'Đối chiếu Excel C/F'}
          <input type="file" accept=".xlsx,.xls" disabled={matching} onChange={event => { const file = event.currentTarget.files?.[0]; if (file) void matchCodFile(file); event.currentTarget.value = ''; }} />
        </label>
        <button type="button" className="btn-secondary" onClick={downloadAll} disabled={loading || items.length === 0}><Download size={16} /> Tải toàn bộ Excel</button>
        <div className="tiktok-invoice-counts">
          <button type="button" className={filter === 'pending' ? 'active' : ''} onClick={() => { setFilter('pending'); setPage(1); }}>Chưa xuất <b>{pendingCount}</b></button>
          <button type="button" className={filter === 'exported' ? 'active' : ''} onClick={() => { setFilter('exported'); setPage(1); }}>Đã xuất <b>{exportedCount}</b></button>
          <button type="button" className={filter === 'all' ? 'active' : ''} onClick={() => { setFilter('all'); setPage(1); }}>Tất cả <b>{items.length}</b></button>
        </div>
        <label className="searchbox tiktok-invoice-search"><Search size={16} /><input value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder="Tìm mã đơn, thời gian, COD…" /></label>
      </div>

      {loading ? (
        <p className="tiktok-invoice-empty">Đang tải danh sách…</p>
      ) : filtered.length === 0 ? (
        <div className="tiktok-invoice-empty">{items.length ? 'Không tìm thấy đơn phù hợp.' : 'Chưa có đơn TikTok. Tải file Excel để tạo danh sách dùng chung.'}</div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data-table tiktok-invoice-table">
              <thead>
                <tr>
                  <th>Mã đơn</th><th>{head?.headerE || 'Cột E'}</th><th>{head?.headerF || 'Cột F'}</th><th>{head?.headerG || 'Cột G'}</th>
                  <th>Thời gian</th><th>COD</th><th>Trạng thái</th><th>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.map(item => (
                  <tr key={item.id}>
                    <td className="tiktok-invoice-cell">{item.valueA || '—'}</td>
                    <td className="tiktok-invoice-cell">{item.valueE || '—'}</td>
                    <td className="tiktok-invoice-cell">{item.valueF || '—'}</td>
                    <td className="tiktok-invoice-cell">{item.valueG || '—'}<small>Excel: {item.fileName} · dòng {item.rowNumber}</small></td>
                    <td className="tiktok-invoice-cell">{item.matchedTime || '—'}</td>
                    <td className="tiktok-invoice-cell">{item.matchedCod || '—'}</td>
                    <td>
                      <span className={`task-badge ${item.exportedAt ? 'complete' : 'remaining'}`}>{item.exportedAt ? 'Đã xuất' : 'Chưa xuất'}</span>
                      {item.exportedAt && <small className="tiktok-invoice-meta">{item.exportedByName || 'Nhân viên'} · {dateTime(item.exportedAt)}</small>}
                    </td>
                    <td><button type="button" className={item.exportedAt ? 'btn-secondary' : 'small-action task-action-approve'} disabled={busyId === item.id} onClick={() => void setExported(item, !item.exportedAt)}>{item.exportedAt ? 'Hoàn tác' : <><Check size={14} /> Đã xuất hóa đơn</>}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <nav className="orders-pagination tiktok-invoice-pagination" aria-label="Phân trang đơn TikTok">
            <button className="btn-secondary" disabled={page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>‹ Trước</button>
            <span>Trang <strong>{page}</strong> / {pageCount} · Hiển thị {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, filtered.length)} / {filtered.length} đơn</span>
            <button className="btn-secondary" disabled={page >= pageCount} onClick={() => setPage(value => Math.min(pageCount, value + 1))}>Tiếp ›</button>
          </nav>
        </>
      )}

      {head && <p className="tiktok-invoice-footnote">Danh sách được cập nhật tự động. File gần nhất: {head.fileName} · tải bởi {head.uploadedByName} lúc {dateTime(head.uploadedAt)}.</p>}
    </section>
  );
}
