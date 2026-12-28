import type { EmailContent, ImapAccount } from '../types/index.js';
import { htmlToPlainText } from './html-to-plain-text.js';
import { formatSent } from './reply-quote.js';

/**
 * Check if an email is HTML-only (no genuine text/plain part).
 * Uses Content-Type header and textContent presence:
 * - top-level text/html => HTML-only (mailparser synthesizes text from HTML)
 * - top-level multipart/* => HTML-only iff textContent is empty/undefined (no genuine text/plain found)
 */
function isHtmlOnlyMessage(email: EmailContent): boolean {
  const contentType = email.headers['content-type'] || email.headers['Content-Type'];
  if (!contentType) return false;

  // Handle both string and object formats
  const contentTypeStr = Array.isArray(contentType)
    ? contentType[0]
    : (typeof contentType === 'string'
       ? contentType
       : (contentType as any).value || String(contentType));

  if (typeof contentTypeStr !== 'string') return false;

  // If top-level is text/html, mailparser synthesizes text from HTML, so no genuine text/plain
  if (contentTypeStr.includes('text/html') && !contentTypeStr.includes('multipart')) {
    return true;
  }

  // For multipart messages: HTML-only if no textContent exists (no genuine text/plain found)
  if (contentTypeStr.includes('multipart')) {
    return !email.textContent;
  }

  // Fallback: assume not HTML-only if we can't determine
  return false;
}

/**
 * Check if an HTML string contains meaningful visible content.
 * Rejects empty strings, whitespace-only, and empty HTML tags like <p></p>.
 * This prevents mailparser's synthesized empty textAsHtml from masking genuine htmlContent.
 */
function hasMeaningfulHtml(html: string | undefined): html is string {
  if (!html) return false;
  // Remove all HTML tags and check if there's any non-whitespace content
  const textOnly = html.replace(/<[^>]*>/g, '');
  return textOnly.trim().length > 0;
}

/**
 * Escape a string for safe insertion into HTML text content. */
function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Escape a string for safe insertion into an HTML attribute value. */
function escapeHtmlAttribute(s: string): string {
  return s.replace(/&/g, '&amp;')
           .replace(/</g, '&lt;')
           .replace(/>/g, '&gt;')
           .replace(/"/g, '&quot;')
           .replace(/'/g, '&#x27;');
}

/**
 * Clean up Outlook SafeLinks in HTML for quoting.
 * Replaces links to *.safelinks.protection.outlook.com with their original
 * destination, whether the tracking URL appears in the href, in the visible
 * anchor text, or both. Preserves human-readable anchor text when present.
 */
function cleanSafeLinks(html: string): string {
  const SAFELINKS_HOST = '.safelinks.protection.outlook.com';

  // Unwrap one SafeLinks URL to its original http/https destination.
  // Returns undefined when the value is not a valid SafeLinks URL.
  const unwrap = (rawValue: string): string | undefined => {
    try {
      const url = new URL(rawValue);
      if (!url.hostname.endsWith(SAFELINKS_HOST)) return undefined;
      // URLSearchParams.get() already percent-decodes, so no need for decodeURIComponent
      const originalUrl = url.searchParams.get('url');
      if (!originalUrl) return undefined;
      const decodedUrlObj = new URL(originalUrl);
      // Only unwrap SafeLinks with http: or https: destinations
      if (!['http:', 'https:'].includes(decodedUrlObj.protocol)) return undefined;
      return originalUrl;
    } catch {
      return undefined;
    }
  };

  return html.replace(/<a\s+([^>]*?)href="([^"]*)"([^>]*?)>([^<]*)<\/a>/g, (match, beforeHref, href, afterHref, textContent) => {
    const unescapedText = textContent.replace(/&amp;/g, '&');
    const unwrappedHref = unwrap(href);
    const unwrappedText = unwrap(unescapedText.trim());

    if (unwrappedHref === undefined && unwrappedText === undefined) {
      return match;
    }

    let newHref = href;
    let newText = textContent;
    if (unwrappedHref !== undefined) {
      newHref = escapeHtmlAttribute(unwrappedHref);
      // If the visible text is the SafeLinks URL itself, show the original destination
      if (unescapedText.trim() === href) {
        newText = escapeHtmlText(unwrappedHref);
      }
    }
    if (unwrappedText !== undefined) {
      // The visible text is a tracking URL: show the original destination instead
      newText = escapeHtmlText(unwrappedText);
    }

    // Reconstruct: ensure proper spacing around href attribute
    const normalizedBeforeHref = beforeHref.trim() ? beforeHref.trim() + ' ' : '';
    return `<a ${normalizedBeforeHref}href="${newHref}"${afterHref}>${newText}</a>`;
  });
}

/**
 * Compose forwarded message body with conventional header block.
 * New content appears first, followed by forwarded message header and original content.
 */
export async function composeForwardBody(
  newText: string | undefined,
  newHtml: string | undefined,
  originalEmail: EmailContent,
  includeQuotedOriginal: boolean,
  timeZone?: string
): Promise<{ text: string; html: string | undefined }> {
  // When the caller supplies only HTML, derive the plain-text content from it
  // so the caller's new message also appears in the text/plain MIME part.
  const newContentText = newText || (newHtml ? await htmlToPlainText(newHtml) : '');
  const newContentHtml = newHtml;

  if (!includeQuotedOriginal) {
    return {
      text: newContentText,
      html: newContentHtml
    };
  }

  const sentLine = formatSent(originalEmail.date, timeZone);
  const ccLine = originalEmail.cc && originalEmail.cc.length > 0 ? originalEmail.cc.join(',') : '';

  // Build forwarded message header for text
  const forwardHeaderText = `\n\n---------- Forwarded message ----------\nFrom: ${originalEmail.from}\nDate: ${sentLine}\nSubject: ${originalEmail.subject}\nTo: ${originalEmail.to.join(',')}\n${ccLine ? `Cc: ${ccLine}\n` : ''}\n`;

  // Select the HTML to quote: prefer the original's actual htmlContent when it
  // carries meaningful markup; use textAsHtml only for text-only originals
  // (where mailparser rendered the plain text as HTML). SafeLinks cleanup is
  // applied to whichever source is selected.
  const cleanHtmlContent = hasMeaningfulHtml(originalEmail.htmlContent)
    ? cleanSafeLinks(originalEmail.htmlContent)
    : undefined;
  const cleanTextAsHtml = !cleanHtmlContent && hasMeaningfulHtml(originalEmail.textAsHtml)
    ? cleanSafeLinks(originalEmail.textAsHtml)
    : undefined;
  const cleanHtml = cleanHtmlContent || cleanTextAsHtml;

  // Plain-text content selection is unchanged: HTML-only originals are
  // converted from the cleaned HTML; messages with a genuine text/plain part
  // quote that text directly.
  const originalTextForQuoting = isHtmlOnlyMessage(originalEmail)
    ? (cleanHtml ? await htmlToPlainText(cleanHtml) : '')
    : (originalEmail.textContent || '');
  const fullText = newContentText + forwardHeaderText + originalTextForQuoting;

  // Build HTML if requested
  let fullHtml: string | undefined;

  if (newContentHtml || cleanHtml || originalEmail.textContent) {
    const forwardHeaderHtml = `\n<div>---------- Forwarded message ----------</div>\n<div><strong>From:</strong> ${escapeHtmlText(originalEmail.from)}</div>\n<div><strong>Date:</strong> ${escapeHtmlText(sentLine)}</div>\n<div><strong>Subject:</strong> ${escapeHtmlText(originalEmail.subject)}</div>\n<div><strong>To:</strong> ${escapeHtmlText(originalEmail.to.join(','))}</div>\n${ccLine ? `<div><strong>Cc:</strong> ${escapeHtmlText(ccLine)}</div>\n` : ''}<br>\n`;
    // Use cleanHtml (htmlContent preferred, textAsHtml for text-only originals)
    const quotedContent = cleanHtml
      ? cleanHtml
      : (originalEmail.textContent
         ? escapeHtmlText(originalEmail.textContent).replace(/\n/g, '<br/>')
         : '');
    // Convert newContentText to HTML if newContentHtml is not provided
    const newContentHtmlFinal = newContentHtml
      ? newContentHtml
      : (newContentText
         ? newContentText
             .split('\n\n')
             .map(p => `<p>${escapeHtmlText(p).replace(/\n/g, '<br/>')}</p>`)
             .join('')
         : '');
    fullHtml = newContentHtmlFinal + forwardHeaderHtml + (quotedContent ? `<blockquote type="cite">${quotedContent}</blockquote>` : '');
  }

  return {
    text: fullText,
    html: fullHtml
  };
}
