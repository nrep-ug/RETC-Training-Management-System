import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { downloadPdfDocument } from '@/lib/pdf-download';
import { captureElementToCanvas } from '@/lib/html2canvas-capture';
import {
    REPORT_MARGIN_X,
    appendStyledPdfFooters,
    layoutStyledReportHeader,
    pdfContentWidthMm,
    pdfFilterTableBase,
} from '@/lib/pdf-report-layout';

const PDF_FORMAT = 'a4';
const PDF_ORIENTATION = 'landscape';
const PAGE_TOP = 10;
const PAGE_FOOTER = 10;
const SLOT_GAP = 4;
const CHART_TITLE_H = 5;

const SUMMARY_ACCENT_RGB = {
    green: [4, 120, 87],
    orange: [255, 136, 41],
    'green-soft': [11, 141, 104],
    'orange-soft': [249, 115, 22],
};

function fitImageToBox(canvas, maxW, maxH) {
    let width = maxW;
    let height = (canvas.height * width) / canvas.width;
    if (height > maxH) {
        height = maxH;
        width = (canvas.width * height) / canvas.height;
    }
    return { width, height };
}

/** Minimum chart image height (mm) before starting a new page. */
const MIN_CHART_IMAGE_MM = 42;

function appendSummaryMetricsGrid(doc, startY, metrics, contentW) {
    const cols = 4;
    const gap = 3;
    const cardW = (contentW - gap * (cols - 1)) / cols;
    const cardH = 21;
    let y = startY;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(51, 65, 85);
    doc.text('Summary metrics', REPORT_MARGIN_X, y);
    y += 6;

    metrics.forEach((metric, index) => {
        const col = index % cols;
        const row = Math.floor(index / cols);
        const x = REPORT_MARGIN_X + col * (cardW + gap);
        const cardY = y + row * (cardH + gap);
        const accent = SUMMARY_ACCENT_RGB[metric.accent] ?? SUMMARY_ACCENT_RGB.green;

        doc.setFillColor(248, 250, 252);
        doc.setDrawColor(226, 232, 240);
        doc.setLineWidth(0.2);
        doc.roundedRect(x, cardY, cardW, cardH, 1.5, 1.5, 'FD');
        doc.setFillColor(...accent);
        doc.rect(x, cardY + 1, 1.2, cardH - 2, 'F');

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(71, 85, 105);
        doc.text(String(metric.label || ''), x + 4, cardY + 6.5);

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(13);
        doc.setTextColor(15, 23, 42);
        doc.text(String(metric.value ?? ''), x + 4, cardY + 13.5);

        if (metric.pct) {
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(7);
            doc.setTextColor(...accent);
            doc.text(String(metric.pct), x + 4, cardY + cardH - 2.5);
        }
    });

    return y + Math.ceil(metrics.length / cols) * (cardH + gap);
}

function drawCoverPage(doc, { filterRows, summaryMetrics = [] }) {
    return layoutStyledReportHeader(doc, 'Analytics report (charts)').then(({ startY }) => {
        const contentW = pdfContentWidthMm(doc);
        const pageH = doc.internal.pageSize.getHeight();

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(51, 65, 85);
        doc.text('Report filters', REPORT_MARGIN_X, startY);
        autoTable(doc, {
            ...pdfFilterTableBase(doc),
            startY: startY + 5,
            head: [['Parameter', 'Value']],
            body: filterRows,
        });

        if (summaryMetrics.length === 0)
            return;

        const metricsStartY = doc.lastAutoTable.finalY + 6;
        const metricsEndY = metricsStartY + 6 + Math.ceil(summaryMetrics.length / 4) * 24;

        if (metricsEndY > pageH - PAGE_FOOTER) {
            doc.addPage(PDF_FORMAT, PDF_ORIENTATION);
            appendSummaryMetricsGrid(doc, PAGE_TOP + 2, summaryMetrics, contentW);
            return;
        }

        appendSummaryMetricsGrid(doc, metricsStartY, summaryMetrics, contentW);
    });
}

function drawChartTitle(doc, title, x, y) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(4, 120, 87);
    doc.text(String(title || 'Chart'), x, y);
}

class ChartPageComposer {
    constructor(doc) {
        this.doc = doc;
        this.contentW = pdfContentWidthMm(doc);
        this.pageH = 0;
        this.cursorY = 0;
    }

    beginPageIfNeeded() {
        if (this.cursorY > 0)
            return;
        this.doc.addPage(PDF_FORMAT, PDF_ORIENTATION);
        this.pageH = this.doc.internal.pageSize.getHeight();
        this.cursorY = PAGE_TOP;
    }

    remainingHeight() {
        return this.pageH - PAGE_FOOTER - this.cursorY;
    }

    startFreshPage() {
        this.cursorY = 0;
        this.beginPageIfNeeded();
    }

    appendCanvas(canvas, title) {
        if (this.cursorY > PAGE_TOP)
            this.startFreshPage();
        else
            this.beginPageIfNeeded();

        const usableH = this.pageH - PAGE_FOOTER - PAGE_TOP;
        const maxChartH = Math.max(MIN_CHART_IMAGE_MM, usableH - CHART_TITLE_H - 12);
        const fitted = fitImageToBox(canvas, this.contentW, maxChartH);
        const blockTotal = CHART_TITLE_H + fitted.height + 8;
        const startY = PAGE_TOP + Math.max(0, (usableH - blockTotal) / 2);
        const titleY = startY + 4;
        const imageTop = startY + CHART_TITLE_H;

        drawChartTitle(this.doc, title, REPORT_MARGIN_X, titleY);
        const x = REPORT_MARGIN_X + (this.contentW - fitted.width) / 2;
        this.doc.addImage(canvas.toDataURL('image/png'), 'PNG', x, imageTop, fitted.width, fitted.height);
        this.cursorY = 0;
    }

    appendError(title, message) {
        this.beginPageIfNeeded();
        if (this.remainingHeight() < CHART_TITLE_H + 12 && this.cursorY > PAGE_TOP) {
            this.startFreshPage();
        }
        drawChartTitle(this.doc, title, REPORT_MARGIN_X, this.cursorY + 4);
        this.doc.setFont('helvetica', 'normal');
        this.doc.setFontSize(9);
        this.doc.setTextColor(185, 28, 28);
        this.doc.text(message, REPORT_MARGIN_X, this.cursorY + CHART_TITLE_H + 4);
        this.cursorY += CHART_TITLE_H + 10 + SLOT_GAP;
    }
}

export async function captureAnalyticsDomSection(element) {
    return captureElementToCanvas(element, { layout: 'chart', compact: true });
}

export function collectAnalyticsChartExportSections(_summaryElement, scopeElement = document) {
    const sections = [];
    scopeElement.querySelectorAll('[data-analytics-export-chart]').forEach((element) => {
        sections.push({
            title: element.getAttribute('data-export-title') || 'Chart',
            element,
        });
    });
    return sections;
}

/** @deprecated use appendStyledPdfFooters — kept for tabular analytics export in page.jsx */
export function appendAnalyticsPdfFooters(doc) {
    appendStyledPdfFooters(doc);
}

export async function loadAnalyticsLogoDataUrl() {
    const { loadReportLogoDataUrl } = await import('@/lib/pdf-report-layout');
    return loadReportLogoDataUrl();
}

export function appendAnalyticsFilterTable(doc, startY, { filterRows, contentW }) {
    autoTable(doc, {
        ...pdfFilterTableBase(doc),
        startY,
        head: [['Parameter', 'Value']],
        body: filterRows,
    });
    return doc.lastAutoTable.finalY + 12;
}

/**
 * Landscape PDF matching Reports tab — cover + two charts per page when they fit; full page for tall charts.
 */
export async function exportAnalyticsChartsPdf({
    filterRows,
    summaryMetrics = [],
    sectionElements = [],
    downloadName,
}) {
    const doc = new jsPDF(PDF_ORIENTATION, 'mm', PDF_FORMAT);
    await drawCoverPage(doc, { filterRows, summaryMetrics });

    const composer = new ChartPageComposer(doc);

    for (const section of sectionElements) {
        if (!section?.element)
            continue;
        try {
            const canvas = await captureAnalyticsDomSection(section.element);
            if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
                throw new Error(`Could not capture "${section.title || 'section'}".`);
            }
            composer.appendCanvas(canvas, section.title || '');
        }
        catch (sectionError) {
            const message = sectionError instanceof Error
                ? sectionError.message
                : `Could not capture "${section.title || 'section'}".`;
            composer.appendError(section.title || 'Chart', message);
        }
    }

    appendStyledPdfFooters(doc);
    downloadPdfDocument(doc, downloadName);
}
