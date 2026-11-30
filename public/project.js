/**
 * Project detail page — overview, quotes, contract, invoices.
 */

class ProjectPage {
    constructor() {
        this.projectId = window.location.pathname.split('/')[2];
        this.data = null;
        this.editingInvoice = null;
        this.linkQuoteDebounce = null;
        this.init();
    }

    async init() {
        try {
            await this.load();
        } catch (error) {
            showAlertModal('Could not load this project.', 'error');
            return;
        }
        this.renderAll();
        const params = new URLSearchParams(window.location.search);
        const hash = (window.location.hash || '').replace('#', '');
        const invoiceId = params.get('invoice');
        const tab = params.get('tab') || hash;
        if (invoiceId) {
            this.showTab('invoices');
            try {
                await this.editInvoice(invoiceId);
            } catch (error) {
                console.error('Could not open invoice from deep link:', error);
            }
            // Drop ?invoice= so refresh doesn't re-open the editor
            if (history.replaceState) {
                history.replaceState(null, '', `${window.location.pathname}#invoices`);
            }
        } else if (['overview', 'quotes', 'contract', 'invoices'].includes(tab)) {
            this.showTab(tab);
            if (params.get('tab') && history.replaceState) {
                history.replaceState(null, '', `${window.location.pathname}#${tab}`);
            }
        }
    }

    async load() {
        this.data = await CRM.api(`/api/projects/${this.projectId}`);
    }

    async reload() {
        await this.load();
        this.renderAll();
    }

    // ---------- Tabs ----------

    showTab(tab) {
        document.querySelectorAll('.crm-tab').forEach((el) => {
            el.classList.toggle('is-active', el.dataset.tab === tab);
        });
        document.querySelectorAll('.crm-panel').forEach((el) => {
            el.classList.toggle('is-active', el.id === `panel-${tab}`);
        });
        if (history.replaceState) {
            history.replaceState(null, '', `#${tab}`);
        }
    }

    // ---------- Render ----------

    isCurrentUserAdmin() {
        try {
            return JSON.parse(localStorage.getItem('user') || '{}').role === 'admin';
        } catch {
            return false;
        }
    }

    canEdit() {
        return (this.data?.accessLevel || this.data?.project?.accessLevel) !== 'read';
    }

    canShare() {
        return !!(this.data?.isOwner || this.data?.project?.isOwner || this.isCurrentUserAdmin());
    }

    renderAll() {
        const { project, quotes, invoices } = this.data;

        document.title = `${project.name} - LumQuote`;
        const titleEl = document.querySelector('.app-page-title');
        if (titleEl) titleEl.textContent = project.name;

        const accessLevel = this.data.accessLevel || project.accessLevel || 'full';
        // Share badge only for non-admin users who were shared in (not owners/admins)
        const showSharedBadge = !this.isCurrentUserAdmin()
            && !project.isOwner
            && !this.data.isOwner
            && accessLevel;
        const sharedBadge = showSharedBadge
            ? `<span class="crm-chip ${accessLevel === 'read' ? 'crm-chip--draft' : 'crm-chip--quoted'}" title="Shared with you">${accessLevel === 'read' ? 'Viewer' : 'Editor'}</span>`
            : '';

        const meta = document.getElementById('projectHeroMeta');
        meta.innerHTML = `
            ${CRM.projectStatusChip(project, invoices)}
            ${sharedBadge}
            <span>${CRM.escapeHtml(CRM.formatDateRange(project.startDate, project.endDate))}</span>
            ${project.client ? `<span>· ${CRM.escapeHtml(project.client.name)}</span>` : ''}
        `;
        document.getElementById('projectStatusChip').innerHTML = CRM.projectStatusChip(project, invoices);

        document.getElementById('quotesTabBadge').textContent = quotes.length;
        document.getElementById('invoicesTabBadge').textContent = invoices.length;

        this.fillOverviewForms();
        this.renderActivity();
        this.renderQuotes();
        this.renderContract();
        this.renderInvoices();
        this.applyAccessUi();
    }

    applyAccessUi() {
        const editable = this.canEdit();
        const shareable = this.canShare();
        const shareBtn = document.getElementById('shareProjectBtn');
        const saveBtn = document.getElementById('saveProjectBtn');
        const saveNotesBtn = document.getElementById('saveNotesBtn');
        const transferBtn = document.getElementById('transferLumDashBtn');
        const note = document.getElementById('projectSaveNote');
        const clientNote = document.getElementById('clientSaveNote');
        const notesNote = document.getElementById('notesSaveNote');

        if (shareBtn) shareBtn.style.display = shareable ? '' : 'none';
        if (saveBtn) saveBtn.style.display = editable ? '' : 'none';
        const sendNowBtn = document.getElementById('sendNowBtn');
        if (sendNowBtn) sendNowBtn.style.display = editable ? '' : 'none';
        if (saveNotesBtn) saveNotesBtn.style.display = editable ? '' : 'none';
        if (transferBtn) transferBtn.style.display = editable ? '' : 'none';
        if (note) {
            note.textContent = editable ? '' : 'You have read-only access to this project.';
        }
        if (clientNote && !editable) {
            clientNote.textContent = 'Read-only access';
        }
        if (notesNote) {
            notesNote.textContent = editable ? '' : 'Read-only access';
        }

        document.querySelectorAll('#panel-overview input, #panel-overview select, #panel-overview textarea').forEach((el) => {
            el.disabled = !editable;
        });
        const lumdashEvent = document.getElementById('projLumdashEvent');
        if (lumdashEvent && (this.data?.lumdashPeers || []).length) {
            lumdashEvent.disabled = true;
        }

        // Hide mutate actions; keep view/copy/download/open/pdf.
        const keepText = /^(open|copy|copied!|pdf|download)/i;
        document.querySelectorAll(
            '#panel-overview .primary-button, #panel-overview .secondary-button, #panel-quotes .primary-button, #panel-quotes .secondary-button, #panel-quotes .crm-btn-sm, #panel-quotes a.crm-btn-sm, #panel-contract .primary-button, #panel-contract .secondary-button, #panel-contract .crm-btn-sm, #panel-contract a.primary-button, #panel-invoices .primary-button, #panel-invoices .secondary-button, #panel-invoices .crm-btn-sm, #panel-invoices a.crm-btn-sm'
        ).forEach((el) => {
            if (el.id === 'shareProjectBtn') return;
            const label = (el.textContent || '').trim();
            if (!editable && keepText.test(label)) {
                el.style.display = '';
                return;
            }
            el.style.display = editable ? '' : 'none';
        });
    }

    fillOverviewForms() {
        const { project } = this.data;
        document.getElementById('projName').value = project.name || '';
        const statusSelect = document.getElementById('projStatus');
        // Booked is not offered as a new choice; keep it visible only for existing booked projects
        let bookedOpt = statusSelect.querySelector('option[value="booked"]');
        if ((project.status || '') === 'booked') {
            if (!bookedOpt) {
                bookedOpt = document.createElement('option');
                bookedOpt.value = 'booked';
                bookedOpt.textContent = 'Booked';
                const quotedOpt = statusSelect.querySelector('option[value="quoted"]');
                if (quotedOpt?.nextSibling) {
                    statusSelect.insertBefore(bookedOpt, quotedOpt.nextSibling);
                } else {
                    statusSelect.appendChild(bookedOpt);
                }
            }
        } else if (bookedOpt) {
            bookedOpt.remove();
        }
        statusSelect.value = project.status || 'lead';
        const invoicedOpt = statusSelect.querySelector('option[value="invoiced"]');
        if (invoicedOpt) {
            const display = CRM.projectDisplayStatus(project, this.data.invoices);
            invoicedOpt.textContent = display.key === 'partial' ? 'Partial' : 'Invoiced';
        }
        document.getElementById('projStart').value = project.startDate || '';
        document.getElementById('projEnd').value = project.endDate || '';
        const place = project.city || project.state
            ? { city: project.city || '', state: project.state || '' }
            : CRM.splitLocation(project.location);
        CRM.writePlaceFields(CRM.bindPlaceFields({
            international: 'projInternational',
            city: 'projCity',
            state: 'projState',
            region: 'projRegion',
            stateLabel: 'projStateLabel'
        }), place.city, place.state);
        document.getElementById('projNotes').value = project.notes || '';
        const quoteLeadSource = (this.data.quotes || []).find((q) => q.leadSource)?.leadSource || '';
        if (window.LeadSources) {
            LeadSources.setLeadSourceFormValue(project.leadSource || quoteLeadSource);
        }
        this.fillLumdashEvent();

        const client = project.client || {};
        const address = client.address || {};
        document.getElementById('clientName').value = client.name || '';
        document.getElementById('clientCompany').value = client.company || '';
        document.getElementById('clientEmail').value = client.email || '';
        document.getElementById('clientPhone').value = client.phone || '';
        document.getElementById('clientStreet').value = address.street || '';
        document.getElementById('clientCity').value = address.city || '';
        document.getElementById('clientState').value = address.state || '';
        document.getElementById('clientZip').value = address.zip || '';
    }

    fillLumdashEvent() {
        const select = document.getElementById('projLumdashEvent');
        const note = document.getElementById('projLumdashPeers');
        if (!select) return;
        const project = this.data?.project || {};
        const options = this.data?.lumdashOptions || [];
        const current = project.lumdashProject?._id || project.lumdashProject || '';
        select.innerHTML = `<option value="">This project</option>${options.map((item) => (
            `<option value="${CRM.escapeHtml(item._id)}">${CRM.escapeHtml(item.name || 'Untitled project')}</option>`
        )).join('')}`;
        select.value = current ? String(current) : '';
        const group = (this.data?.lumdashGroup || []).filter((item) => item && item._id);
        const others = group.filter((item) => String(item._id) !== String(project._id));
        const list = document.getElementById('projLumdashGroup');
        if (list) {
            list.innerHTML = others.length ? others.map((item) => {
                const dates = CRM.formatDateRange(item.startDate, item.endDate);
                return `<li>
                    <a href="/projects/${CRM.escapeHtml(item._id)}">${CRM.projectGroupIcon(item.isPrimary ? 'primary' : 'member')}${CRM.escapeHtml(item.name || 'Untitled project')}</a>
                    ${dates ? `<span class="crm-inline-note">${CRM.escapeHtml(dates)}</span>` : ''}
                </li>`;
            }).join('') : '';
        }
        if (!note) return;
        if (others.length && current) {
            note.textContent = 'LumDash uses the main project’s event for this group.';
        } else if (others.length) {
            note.textContent = 'LumDash uses this project’s event for the group.';
        } else {
            note.textContent = 'This project is its own group until other projects join it.';
        }
    }

    // ---------- Overview actions ----------

    formatActivityWhen(value) {
        if (!value) return '';
        const date = new Date(value);
        if (isNaN(date.getTime())) return '';
        return date.toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit'
        });
    }

    emailLogLabel(type, docKind) {
        const labels = {
            sent_link: docKind === 'invoice' ? 'Invoice emailed' : 'Contract emailed',
            sent_bundle: 'Contract and invoice emailed',
            signed_copy: 'Signed copy emailed',
            copy_request: docKind === 'invoice' ? 'Invoice copy emailed' : 'Contract copy emailed',
            receipt: 'Payment receipt emailed',
            receipt_installment: 'Installment receipt emailed',
            owner_signed: 'Staff notified — contract signed',
            owner_paid: 'Staff notified — invoice paid',
            owner_paid_installment: 'Staff notified — installment paid',
            owner_payment_review: 'Staff alerted — payment needs review'
        };
        return labels[type] || (docKind === 'invoice' ? `Invoice email (${type})` : `Contract email (${type})`);
    }

    pushActivity(events, at, title, detail = '') {
        if (!at) return;
        const when = new Date(at);
        if (isNaN(when.getTime())) return;
        events.push({ at: when.getTime(), title, detail });
    }

    appendEmailLogActivity(events, emailLog, docKind, docLabel) {
        (emailLog || []).forEach((entry) => {
            const to = Array.isArray(entry.to) ? entry.to.filter(Boolean).join(', ') : '';
            const baseDetail = [docLabel, to ? `to ${to}` : ''].filter(Boolean).join(' · ');
            this.pushActivity(events, entry.sentAt, this.emailLogLabel(entry.type, docKind), baseDetail);
            if (entry.openedAt) {
                const opens = entry.openCount > 1 ? ` · ${entry.openCount} opens` : '';
                this.pushActivity(
                    events,
                    entry.openedAt,
                    'Email opened',
                    `${this.emailLogLabel(entry.type, docKind)}${opens}`
                );
            }
        });
    }

    buildActivityEvents() {
        const events = [];
        const { project, contract, invoices } = this.data || {};

        if (project?.createdAt) {
            this.pushActivity(events, project.createdAt, 'Project created');
        }

        if (contract) {
            const contractLabel = contract.title || 'Contract';
            this.pushActivity(events, contract.sentAt, 'Contract sent', contractLabel);
            if (contract.firstViewedAt) {
                const views = contract.viewCount > 1 ? `${contract.viewCount} views` : '1 view';
                this.pushActivity(events, contract.firstViewedAt, 'Contract page viewed', views);
            }
            if (contract.signature?.signedAt) {
                const external = contract.source === 'external' || contract.signature.method === 'external';
                if (external && (contract.uploadedFile?.filename || contract.uploadedFile?.localPath)) {
                    this.pushActivity(
                        events,
                        contract.signature.signedAt,
                        'External contract uploaded',
                        contract.uploadedFile?.filename || contractLabel
                    );
                } else if (external) {
                    this.pushActivity(events, contract.signature.signedAt, 'Contract marked signed', contractLabel);
                } else {
                    const signer = contract.signature.name ? `by ${contract.signature.name}` : '';
                    this.pushActivity(events, contract.signature.signedAt, 'Contract signed', signer);
                }
            }
            if (contract.countersignature?.signedAt) {
                const signer = contract.countersignature.name ? `by ${contract.countersignature.name}` : '';
                this.pushActivity(events, contract.countersignature.signedAt, 'Contract countersigned', signer);
            }
            this.appendEmailLogActivity(events, contract.emailLog, 'contract', contractLabel);
        }

        (invoices || []).forEach((invoice) => {
            if (!invoice || invoice.status === 'void') return;
            const invLabel = invoice.invoiceNumber || 'Invoice';
            this.pushActivity(events, invoice.sentAt, 'Invoice sent', invLabel);
            if (invoice.firstViewedAt) {
                const views = invoice.viewCount > 1 ? `${invoice.viewCount} views` : '1 view';
                this.pushActivity(events, invoice.firstViewedAt, 'Invoice page viewed', `${invLabel} · ${views}`);
            }
            (invoice.paymentPlan?.installments || []).forEach((inst, index) => {
                if (inst?.paidAt) {
                    this.pushActivity(
                        events,
                        inst.paidAt,
                        'Installment paid',
                        `${invLabel} · ${inst.label || `Payment ${index + 1}`}`
                    );
                }
            });
            if (invoice.paidAt) {
                this.pushActivity(events, invoice.paidAt, 'Invoice paid', invLabel);
            }
            this.appendEmailLogActivity(events, invoice.emailLog, 'invoice', invLabel);
        });

        events.sort((a, b) => b.at - a.at);
        return events;
    }

    renderActivity() {
        const list = document.getElementById('projectActivityList');
        if (!list) return;
        const events = this.buildActivityEvents();
        if (!events.length) {
            list.innerHTML = '<p class="crm-inline-note" style="margin:0">No activity yet.</p>';
            return;
        }
        list.innerHTML = events.map((event) => `
            <div class="crm-activity-item">
                <div class="crm-activity-item-main">
                    <span class="crm-activity-title">${CRM.escapeHtml(event.title)}</span>
                    ${event.detail ? `<span class="crm-activity-detail">${CRM.escapeHtml(event.detail)}</span>` : ''}
                </div>
                <time class="crm-activity-when">${CRM.escapeHtml(this.formatActivityWhen(event.at))}</time>
            </div>
        `).join('');
    }

    async saveNotes() {
        try {
            await CRM.api(`/api/projects/${this.projectId}`, {
                method: 'PUT',
                body: { notes: document.getElementById('projNotes').value }
            });
            if (this.data?.project) this.data.project.notes = document.getElementById('projNotes').value;
            const note = document.getElementById('notesSaveNote');
            if (note) {
                note.textContent = 'Saved.';
                setTimeout(() => {
                    if (note.textContent === 'Saved.') note.textContent = '';
                }, 2000);
            }
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    sendNowPlan() {
        const { project, quotes = [], contract, invoices = [] } = this.data || {};
        const email = String(project?.client?.email || '').trim();
        const billable = invoices.filter((inv) => inv && inv.status !== 'void');
        const needsContract = !contract;
        const needsInvoice = billable.length === 0;
        const quote = quotes.length === 1 ? quotes[0] : null;
        const quoteLabel = quote ? this.quoteTitle(quote) : '';

        if (!email) {
            return { error: 'Add a client email on this project first.' };
        }
        if (billable.length > 1) {
            return { error: 'This project has more than one invoice. Send the one you want from the Invoices tab.' };
        }
        if ((needsContract || needsInvoice) && quotes.length !== 1) {
            return {
                error: quotes.length === 0
                    ? 'Link exactly one quote to this project before Send It! can generate a contract or invoice.'
                    : 'This project has more than one quote. Generate the contract and invoice from the right quote first, then use Send It!'
            };
        }

        const contractAction = needsContract
            ? 'generate'
            : (contract.status === 'signed' ? 'skip' : 'send');
        const invoiceAction = needsInvoice
            ? 'create'
            : (billable[0].status === 'paid' ? 'skip' : 'send');

        if (contractAction === 'skip' && invoiceAction === 'skip') {
            return { error: 'Nothing to send. The contract is already signed and the invoice is already paid.' };
        }

        const clientName = String(project?.client?.name || '').trim();
        const who = clientName
            ? `${CRM.escapeHtml(clientName)} (${CRM.escapeHtml(email)})`
            : CRM.escapeHtml(email);
        const quoteHtml = quoteLabel ? `“${CRM.escapeHtml(quoteLabel)}”` : 'the quote';

        let contractDetail;
        let contractSkip = false;
        if (contractAction === 'generate') {
            contractDetail = `Create it from ${quoteHtml} and email the signing link.`;
        } else if (contractAction === 'send') {
            contractDetail = 'Email the existing signing link.';
        } else {
            contractDetail = 'Already signed — won’t send again.';
            contractSkip = true;
        }

        let invoiceDetail;
        let invoiceSkip = false;
        if (invoiceAction === 'create') {
            invoiceDetail = `Create it from ${quoteHtml} and email it. Due in full, no deposit plan.`;
        } else if (invoiceAction === 'send') {
            invoiceDetail = `Email ${CRM.escapeHtml(billable[0].invoiceNumber)}.`;
        } else {
            invoiceDetail = `${CRM.escapeHtml(billable[0].invoiceNumber)} is already paid — won’t send again.`;
            invoiceSkip = true;
        }

        const canCopyEmail = !needsContract && !needsInvoice;
        const copyHtml = canCopyEmail ? `
                <div class="send-it-copy-actions">
                    <button type="button" class="secondary-button" id="sendItCopyEmailBtn">Copy for email</button>
                    <p class="field-hint">Copies a styled message with links so you can paste it into Gmail and send from your inbox.</p>
                </div>` : '';

        const html = `
            <div class="send-it-copy">
                <p>This sends <strong>one email</strong> to <strong>${who}</strong> with the contract and invoice.</p>
                <ul>
                    <li class="${contractSkip ? 'is-skip' : ''}"><span class="send-it-label">Contract</span>${contractDetail}</li>
                    <li class="${invoiceSkip ? 'is-skip' : ''}"><span class="send-it-label">Invoice</span>${invoiceDetail}</li>
                </ul>
                ${copyHtml}
            </div>`;

        return { email, html, canCopyEmail };
    }

    async copySendItEmail(button) {
        const original = button ? button.textContent : '';
        if (button) {
            button.disabled = true;
            button.textContent = 'Copying...';
        }
        try {
            const result = await CRM.api(`/api/projects/${this.projectId}/email-copy`, { method: 'POST' });
            const ok = await CRM.copyHtmlToClipboard(result.html, result.text);
            if (!ok) throw new Error('Could not copy to the clipboard.');
            if (button) button.textContent = 'Copied!';
            const subjectNote = result.subject ? ` Subject: ${result.subject}` : '';
            showAlertModal(
                `Email copied. Paste it into Gmail or another mail app.${subjectNote}`,
                'success',
                null,
                true
            );
            await this.reload();
            this.renderAll();
        } catch (error) {
            showAlertModal(error.message, 'error');
            if (button) button.textContent = original || 'Copy for email';
        } finally {
            if (button) {
                button.disabled = false;
                setTimeout(() => {
                    if (button.textContent === 'Copied!') button.textContent = original || 'Copy for email';
                }, 2500);
            }
        }
    }

    async sendNow() {
        const plan = this.sendNowPlan();
        if (plan.error) {
            showAlertModal(plan.error, 'error');
            return;
        }
        const confirmedPromise = showConfirmModal(plan.html, 'Send It!', 'Send It!', 'Cancel', true);
        const copyBtn = document.getElementById('sendItCopyEmailBtn');
        if (copyBtn) {
            copyBtn.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                this.copySendItEmail(copyBtn);
            });
        }
        const confirmed = await confirmedPromise;
        if (!confirmed) return;

        const button = document.getElementById('sendNowBtn');
        const original = button ? button.textContent : '';
        if (button) {
            button.disabled = true;
            button.textContent = 'Sending...';
        }
        try {
            const result = await CRM.api(`/api/projects/${this.projectId}/send-now`, { method: 'POST' });
            await this.reload();
            this.renderAll();
            const emailedTo = (result.emailedTo || [plan.email]).join(', ');
            showAlertModal(
                `Sent one email to ${emailedTo} with the contract and invoice.`,
                'success',
                'Send It!'
            );
        } catch (error) {
            showAlertModal(error.message, 'error');
        } finally {
            if (button) {
                button.disabled = false;
                button.textContent = original || 'Send It!';
            }
        }
    }

    async saveProject() {
        const previousStatus = this.data?.project?.status || 'lead';
        const nextStatus = document.getElementById('projStatus').value;
        const leadSourceError = window.LeadSources
            ? LeadSources.validateLeadSourceForm({ required: false })
            : null;
        if (leadSourceError) {
            showAlertModal(leadSourceError, 'error');
            return;
        }
        const leadSource = window.LeadSources
            ? LeadSources.getLeadSourceFromForm()
            : (document.getElementById('leadSource')?.value || '').trim();
        const place = CRM.readPlaceFields(CRM.bindPlaceFields({
            international: 'projInternational',
            city: 'projCity',
            state: 'projState',
            region: 'projRegion',
            stateLabel: 'projStateLabel'
        }));
        try {
            await CRM.api(`/api/projects/${this.projectId}`, {
                method: 'PUT',
                body: {
                    name: document.getElementById('projName').value.trim(),
                    status: nextStatus,
                    startDate: document.getElementById('projStart').value || null,
                    endDate: document.getElementById('projEnd').value || null,
                    notes: document.getElementById('projNotes').value,
                    city: place.city || null,
                    state: place.state || null,
                    leadSource: leadSource || null,
                    lumdashProject: document.getElementById('projLumdashEvent')?.value || null
                }
            });
            showAlertModal('Project saved.', 'success', null, true);
            await this.reload();
            if (nextStatus === 'booked' && window.LumDashIntegration?.onProjectMarkedAsBooked) {
                await window.LumDashIntegration.onProjectMarkedAsBooked(this.projectId, previousStatus);
            }
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async transferToLumDash() {
        if (!window.LumDashIntegration?.transferProjectToLumDash) {
            showAlertModal('LumDash integration is not available.', 'error');
            return;
        }
        try {
            await window.LumDashIntegration.transferProjectToLumDash(this.projectId);
        } catch (error) {
            showAlertModal(error.message || 'Failed to transfer to LumDash.', 'error');
        }
    }

    // ---------- Share ----------

    async openShareModal() {
        if (!this.canShare()) {
            showAlertModal('Only the owner can manage sharing.', 'error');
            return;
        }
        const project = this.data?.project;
        document.getElementById('shareProjectName').textContent = `"${project?.name || 'Project'}"`;
        document.getElementById('shareProjectUserSearch').value = '';
        document.getElementById('selectedShareProjectUserId').value = '';
        document.getElementById('selectedShareProjectUserName').textContent = '';
        document.querySelector('input[name="projectAccessLevel"][value="read"]').checked = true;
        await this.loadShareableUsers();
        await this.loadSharedUsers();
        document.getElementById('shareProjectModal').style.display = 'flex';
        this.setupShareUserSearch();
    }

    closeShareModal() {
        document.getElementById('shareProjectModal').style.display = 'none';
        document.getElementById('shareProjectUserDropdown').style.display = 'none';
    }

    async loadShareableUsers() {
        try {
            const response = await fetch('/api/shareable-users', { credentials: 'include' });
            if (!response.ok) throw new Error('Failed to load users');
            this.shareableUsers = await response.json();
        } catch (error) {
            console.error(error);
            this.shareableUsers = [];
        }
    }

    setupShareUserSearch() {
        const searchInput = document.getElementById('shareProjectUserSearch');
        const dropdown = document.getElementById('shareProjectUserDropdown');
        const newSearchInput = searchInput.cloneNode(true);
        searchInput.parentNode.replaceChild(newSearchInput, searchInput);
        newSearchInput.addEventListener('focus', () => {
            this.renderShareUserDropdown('');
            dropdown.style.display = 'block';
        });
        newSearchInput.addEventListener('input', (e) => {
            this.renderShareUserDropdown(e.target.value);
            dropdown.style.display = 'block';
        });
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.share-user-dropdown')) dropdown.style.display = 'none';
        });
    }

    renderShareUserDropdown(searchTerm) {
        const dropdown = document.getElementById('shareProjectUserDropdown');
        const currentUser = JSON.parse(localStorage.getItem('user') || '{}');
        const filtered = (this.shareableUsers || []).filter((user) =>
            user.name.toLowerCase().includes((searchTerm || '').toLowerCase())
            && user.name !== currentUser.name
        );
        if (!filtered.length) {
            dropdown.innerHTML = '<div class="share-user-item no-results">No users found</div>';
            return;
        }
        dropdown.innerHTML = filtered.map((user) => `
            <div class="share-user-item" onclick="projectPage.selectShareUser('${user._id}', '${CRM.escapeJs(user.name)}')">
                <span class="share-user-name">${CRM.escapeHtml(user.name)}</span>
                ${user.email ? `<span class="share-user-email">${CRM.escapeHtml(user.email)}</span>` : ''}
            </div>
        `).join('');
    }

    selectShareUser(userId, userName) {
        document.getElementById('selectedShareProjectUserId').value = userId;
        document.getElementById('selectedShareProjectUserName').textContent = userName;
        document.getElementById('shareProjectUserSearch').value = userName;
        document.getElementById('shareProjectUserDropdown').style.display = 'none';
    }

    async addShare() {
        const userId = document.getElementById('selectedShareProjectUserId').value;
        const accessLevel = document.querySelector('input[name="projectAccessLevel"]:checked').value;
        if (!userId) {
            showAlertModal('Please select a user to share with', 'error');
            return;
        }
        try {
            const result = await CRM.api(`/api/projects/${this.projectId}/share`, {
                method: 'POST',
                body: { userId, accessLevel }
            });
            document.getElementById('selectedShareProjectUserId').value = '';
            document.getElementById('selectedShareProjectUserName').textContent = '';
            document.getElementById('shareProjectUserSearch').value = '';
            await this.loadSharedUsers();
            showAlertModal(result.message || 'Project shared successfully!', 'success', null, true);
        } catch (error) {
            showAlertModal(error.message || 'Failed to share project', 'error');
        }
    }

    async loadSharedUsers() {
        const container = document.getElementById('sharedProjectUsersList');
        try {
            const sharedUsers = await CRM.api(`/api/projects/${this.projectId}/shared-with`);
            if (!sharedUsers.length) {
                container.innerHTML = '<p class="no-shares-message">Not shared with anyone yet</p>';
                return;
            }
            container.innerHTML = sharedUsers.map((share) => `
                <div class="shared-user-item">
                    <div class="shared-user-info">
                        <span class="shared-user-name">${CRM.escapeHtml(share.user?.name || 'Unknown User')}</span>
                        <span class="shared-user-access ${share.accessLevel}">${share.accessLevel === 'read' ? 'Read Only' : 'Full Access'}</span>
                    </div>
                    <button class="remove-share-btn" onclick="projectPage.removeShare('${share.user?._id}')" title="Remove access">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
            `).join('');
        } catch (error) {
            container.innerHTML = '<p class="no-shares-message">Failed to load shared users</p>';
        }
    }

    async removeShare(userId) {
        if (!userId) return;
        const confirmed = await showConfirmModal(
            'Are you sure you want to remove this user\'s access?',
            'Remove Access',
            'Remove',
            'Cancel'
        );
        if (!confirmed) return;
        try {
            await CRM.api(`/api/projects/${this.projectId}/share/${userId}`, { method: 'DELETE' });
            await this.loadSharedUsers();
            showAlertModal('Share access removed.', 'success', null, true);
        } catch (error) {
            showAlertModal(error.message || 'Failed to remove access', 'error');
        }
    }

    async saveClient() {
        const name = document.getElementById('clientName').value.trim();
        if (!name) {
            showAlertModal('Client name is required.', 'error');
            return;
        }
        const body = {
            name,
            company: document.getElementById('clientCompany').value.trim(),
            email: document.getElementById('clientEmail').value.trim(),
            phone: document.getElementById('clientPhone').value.trim(),
            address: {
                street: document.getElementById('clientStreet').value.trim(),
                city: document.getElementById('clientCity').value.trim(),
                state: document.getElementById('clientState').value.trim(),
                zip: document.getElementById('clientZip').value.trim()
            }
        };
        try {
            const existing = this.data.project.client;
            if (existing) {
                await CRM.api(`/api/crm/clients/${existing._id}`, { method: 'PUT', body });
            } else {
                const client = await CRM.api('/api/crm/clients', { method: 'POST', body });
                await CRM.api(`/api/projects/${this.projectId}`, { method: 'PUT', body: { clientId: client._id } });
            }
            showAlertModal('Client saved.', 'success', null, true);
            await this.reload();
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    // ---------- Quotes tab ----------

    quoteTitle(quote) {
        return quote.quoteData?.quoteTitle || quote.name;
    }

    quoteServiceDate(quote) {
        const dates = (quote.quoteData?.days || []).map((d) => d.date).filter(Boolean).sort();
        if (dates.length === 0) return '—';
        return CRM.formatDateRange(dates[0], dates[dates.length - 1]);
    }

    quoteHasInvoice(quote) {
        const quoteId = quote?._id != null ? String(quote._id) : '';
        if (!quoteId) return false;
        return (this.data?.invoices || []).some((inv) => {
            if (!inv || inv.status === 'void') return false;
            const source = inv.sourceQuote;
            const sourceId = source && typeof source === 'object' ? source._id : source;
            return sourceId != null && String(sourceId) === quoteId;
        });
    }

    renderQuotes() {
        const area = document.getElementById('quotesListArea');
        const { quotes } = this.data;
        if (quotes.length === 0) {
            area.innerHTML = `<div class="crm-empty"><p>No quotes linked to this project yet.</p></div>`;
            return;
        }
        area.innerHTML = `
            <div class="crm-table-scroll">
            <table class="crm-table">
                <thead><tr>
                    <th>Quote</th>
                    <th class="col-fold-sm">Location</th>
                    <th class="col-fold-sm">Service Date</th>
                    <th class="num">Total</th>
                    <th></th>
                </tr></thead>
                <tbody>
                    ${quotes.map((q) => {
                        const location = q.location || '';
                        const serviceDate = this.quoteServiceDate(q);
                        const metaHtml = CRM.listRowMeta([
                            location ? CRM.escapeHtml(location) : '',
                            serviceDate && serviceDate !== '—' ? CRM.escapeHtml(serviceDate) : ''
                        ]);
                        const hasInvoice = this.quoteHasInvoice(q);
                        const invoiceLabel = hasInvoice ? 'Invoice' : 'Create Invoice';
                        return `
                        <tr>
                            <td>
                                <div class="list-row-primary">
                                    <strong>${CRM.escapeHtml(this.quoteTitle(q))}</strong>
                                    ${metaHtml}
                                </div>
                            </td>
                            <td class="col-fold-sm">${CRM.escapeHtml(q.location || '—')}</td>
                            <td class="col-fold-sm">${CRM.escapeHtml(serviceDate)}</td>
                            <td class="num">${CRM.money(q.quoteData?.total || 0, { cents: false })}</td>
                            <td>
                                <div class="crm-row-actions">
                                    <button class="crm-btn-sm primary" onclick="projectPage.openQuote('${CRM.escapeJs(q.name)}')">Open</button>
                                    <button class="crm-btn-sm" onclick="projectPage.invoiceFromQuote('${CRM.escapeJs(q.name)}')">${invoiceLabel}</button>
                                    <button class="crm-btn-sm danger" onclick="projectPage.unlinkQuote('${CRM.escapeJs(q.name)}')">Unlink</button>
                                </div>
                            </td>
                        </tr>`;
                    }).join('')}
                </tbody>
            </table>
            </div>`;
    }

    async openQuote(quoteName) {
        try {
            const quoteData = await CRM.api(`/api/load-quote/${encodeURIComponent(quoteName)}`);
            const project = this.data?.project;
            if (project) {
                if (!quoteData.location && project.location) quoteData.location = project.location;
                if (!quoteData.city && project.city) quoteData.city = project.city;
                if (!quoteData.state && project.state) quoteData.state = project.state;
                if (!quoteData.leadSource && project.leadSource) quoteData.leadSource = project.leadSource;
            }
            sessionStorage.setItem('loadQuoteData', JSON.stringify(quoteData));
            window.location.href = '/quote';
        } catch (error) {
            showAlertModal('Failed to open quote.', 'error');
        }
    }

    openInvoiceInQuoteEditor(invoiceId) {
        const inv = this.editingInvoice;
        if (!inv || String(inv._id) !== String(invoiceId)) {
            showAlertModal('Open the invoice editor first.', 'error');
            return;
        }
        if (inv.status === 'void') {
            showAlertModal('Void invoices cannot be edited in the quote editor.', 'error');
            return;
        }
        sessionStorage.removeItem('loadQuoteData');
        sessionStorage.removeItem('lumquote_start_new');
        sessionStorage.setItem('invoiceEditorSession', JSON.stringify({
            invoiceId: inv._id,
            projectId: this.projectId,
            invoiceNumber: inv.invoiceNumber,
            returnUrl: `/projects/${this.projectId}?invoice=${encodeURIComponent(inv._id)}`
        }));
        window.location.href = '/quote';
    }

    async unlinkQuote(quoteName) {
        const confirmed = await showConfirmModal(`Remove "${quoteName}" from this project? The quote itself is kept.`, 'Unlink Quote', 'Unlink');
        if (!confirmed) return;
        try {
            await CRM.api(`/api/projects/${this.projectId}/unlink-quote`, { method: 'POST', body: { quoteName } });
            await this.reload();
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    openLinkQuoteModal() {
        document.getElementById('linkQuoteModal').style.display = 'flex';
        document.getElementById('linkQuoteSearch').value = '';
        this.searchLinkableQuotes();
    }

    closeLinkQuoteModal() {
        document.getElementById('linkQuoteModal').style.display = 'none';
    }

    searchLinkableQuotes() {
        clearTimeout(this.linkQuoteDebounce);
        this.linkQuoteDebounce = setTimeout(async () => {
            const container = document.getElementById('linkQuoteResults');
            container.innerHTML = '<div class="crm-loading">Searching…</div>';
            try {
                const search = document.getElementById('linkQuoteSearch').value;
                const params = new URLSearchParams({ page: 1, limit: 20, archived: false });
                if (search) params.append('search', search);
                const data = await CRM.api(`/api/saved-quotes?${params}`);
                const linkedNames = new Set(this.data.quotes.map((q) => q.name));
                const candidates = (data.quotes || []).filter((q) => !linkedNames.has(q.name));
                if (candidates.length === 0) {
                    container.innerHTML = '<div class="crm-empty"><p>No matching quotes found.</p></div>';
                    return;
                }
                container.innerHTML = candidates.map((q) => `
                    <div class="template-list-item">
                        <div>
                            <strong>${CRM.escapeHtml(this.quoteTitle(q))}</strong>
                            <div class="template-meta">${CRM.escapeHtml([q.clientName, q.clientCompany].filter(Boolean).join(' · ') || 'No client')} · ${CRM.money(q.quoteData?.total || 0, { cents: false })}${q.project ? ' · linked to another project' : ''}</div>
                        </div>
                        <button class="crm-btn-sm primary" onclick="projectPage.linkQuote('${CRM.escapeJs(q.name)}')">Link</button>
                    </div>`).join('');
            } catch (error) {
                container.innerHTML = `<div class="crm-empty"><p>${CRM.escapeHtml(error.message)}</p></div>`;
            }
        }, 250);
    }

    async linkQuote(quoteName) {
        try {
            await CRM.api(`/api/projects/${this.projectId}/link-quote`, { method: 'POST', body: { quoteName } });
            this.closeLinkQuoteModal();
            showAlertModal('Quote linked to project.', 'success', null, true);
            await this.reload();
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    // ---------- Contract tab ----------

    contractLinkHtml(contract) {
        if (!contract || contract.source === 'external') return '';
        const isSigned = contract.status === 'signed';
        if (!contract.publicToken) {
            if (isSigned) return '';
            return `
                <section class="invoice-section">
                    <h3>Client link</h3>
                    <p class="crm-inline-note">Create a link when the client should review and sign this contract.</p>
                    <button type="button" class="secondary-button" onclick="projectPage.sendContract()">Create client link</button>
                </section>`;
        }
        const url = `${window.location.origin}/sign/${contract.publicToken}`;
        return `
            <section class="invoice-section">
                <h3>Client link</h3>
                <div class="invoice-share-link">
                    <input type="text" readonly id="contractLinkText" value="${CRM.escapeHtml(url)}" aria-label="Client signing link" onclick="this.select()">
                    <button type="button" class="crm-btn-sm" onclick="projectPage.copyLink('${CRM.escapeJs(url)}', this)">Copy link</button>
                    <a class="crm-btn-sm" href="/sign/${CRM.escapeHtml(contract.publicToken)}" target="_blank" rel="noopener noreferrer">Open</a>
                    ${isSigned ? '' : `<button type="button" class="crm-btn-sm primary" onclick="projectPage.emailContract()">Email client</button>`}
                </div>
                ${this.docTrackingHtml(contract)}
            </section>`;
    }

    renderContract() {
        const area = document.getElementById('contractArea');
        const contract = this.data.contract;

        if (!contract) {
            area.innerHTML = `
                <div class="crm-card">
                    <div class="crm-card-header">
                        <h3>Contract</h3>
                    </div>
                    <section class="invoice-section">
                        <h3>Create a contract</h3>
                        <p class="crm-inline-note">Generate one from a quote to send for signature, or record a contract that was already signed outside LumQuote.</p>
                        <div class="crm-actions-row">
                            <button class="primary-button" onclick="projectPage.openGenerateContractModal()">Generate from Quote</button>
                            <button class="secondary-button" onclick="document.getElementById('contractFileInput').click()">Upload signed PDF</button>
                            <input type="file" id="contractFileInput" accept="application/pdf" hidden onchange="projectPage.uploadContract(this.files[0])">
                            <button class="secondary-button" onclick="projectPage.markContractSigned()">Mark as signed</button>
                        </div>
                    </section>
                </div>`;
            return;
        }

        if (contract.source === 'external') {
            const signedAt = contract.signature?.signedAt
                ? new Date(contract.signature.signedAt).toLocaleString('en-US')
                : '';
            const hasFile = !!(contract.uploadedFile?.publicId || contract.uploadedFile?.localPath);
            area.innerHTML = `
                <div class="crm-card">
                    <div class="crm-card-header">
                        <h3>${CRM.escapeHtml(contract.title || 'Contract')}</h3>
                        ${CRM.contractStatusChip(contract.status)}
                    </div>
                    <section class="invoice-section">
                        <h3>${hasFile ? 'Filed contract' : 'Signed outside LumQuote'}</h3>
                        <p class="crm-inline-note">${hasFile ? 'Signed outside LumQuote' : 'Marked as signed'}${signedAt ? ` on ${CRM.escapeHtml(signedAt)}` : ''}.${hasFile ? '' : ' Upload the PDF if you have it.'}</p>
                        ${hasFile ? `
                        <div class="contract-file-box">
                            <span>${CRM.escapeHtml(contract.uploadedFile?.filename || 'contract.pdf')}</span>
                            <a class="crm-btn-sm" href="/api/contracts/${contract._id}/file" target="_blank">View</a>
                        </div>
                        ${this.contractFilePreview(contract)}
                        ` : ''}
                    </section>
                    <section class="invoice-section">
                        <div class="crm-actions-row">
                            <button class="secondary-button" onclick="document.getElementById('externalContractFileInput').click()">${hasFile ? 'Replace PDF' : 'Upload signed PDF'}</button>
                            <input type="file" id="externalContractFileInput" accept="application/pdf" hidden onchange="projectPage.uploadContract(this.files[0])">
                            <button class="crm-btn-sm danger" onclick="projectPage.deleteContract()">Delete</button>
                        </div>
                    </section>
                </div>`;
            return;
        }

        const isSigned = contract.status === 'signed';
        const sig = contract.signature || {};
        const statusRow = `
            <div class="crm-card-header">
                <h3>${CRM.escapeHtml(contract.title || 'Contract')}</h3>
                ${CRM.contractStatusChip(contract.status)}
            </div>`;
        const signedWhen = sig.signedAt ? CRM.escapeHtml(new Date(sig.signedAt).toLocaleString('en-US')) : '';
        const signedBlock = !isSigned ? '' : (sig.method === 'external' ? `
            <section class="invoice-section">
                <h3>Signature</h3>
                <p class="crm-inline-note">Marked as signed outside LumQuote${signedWhen ? ` on ${signedWhen}` : ''}.</p>
            </section>` : `
            <section class="invoice-section">
                <h3>Client signature</h3>
                <p class="crm-inline-note">
                    Signed by <strong>${CRM.escapeHtml(sig.name || '')}</strong> (${sig.method === 'drawn' ? 'drawn' : 'typed'} signature)
                    on ${signedWhen}.
                    IP ${CRM.escapeHtml(sig.ip || 'n/a')}.
                </p>
                <p class="crm-inline-note">Document SHA-256: <code>${CRM.escapeHtml(sig.documentHash || 'n/a')}</code></p>
                ${sig.method === 'drawn' && sig.imageData ? `<img class="contract-signature-image" src="${sig.imageData}" alt="Signature">` : ''}
            </section>`);
        const counterBlock = this.countersignBlock(contract);

        if (contract.source === 'uploaded') {
            area.innerHTML = `
                <div class="crm-card">
                    ${statusRow}
                    ${this.contractLinkHtml(contract)}
                    <section class="invoice-section">
                        <h3>Contract file</h3>
                        <div class="contract-file-box">
                            <span>${CRM.escapeHtml(contract.uploadedFile?.filename || 'contract.pdf')}</span>
                            <a class="crm-btn-sm" href="/api/contracts/${contract._id}/file" target="_blank">View</a>
                        </div>
                        ${this.contractFilePreview(contract)}
                    </section>
                    <section class="invoice-section">
                        <div class="crm-actions-row">
                            ${isSigned && sig.method !== 'external' ? `
                                <a class="primary-button" style="text-decoration:none" href="/api/contracts/${contract._id}/pdf">Download Signature Certificate</a>
                            ` : `
                                ${isSigned ? '' : `<button class="secondary-button" onclick="projectPage.markContractSigned()">Mark as signed</button>`}
                                <button class="secondary-button" onclick="document.getElementById('contractFileInput').click()">${isSigned ? 'Replace PDF' : 'Upload signed PDF'}</button>
                                <input type="file" id="contractFileInput" accept="application/pdf" hidden onchange="projectPage.uploadContract(this.files[0])">
                                <button class="crm-btn-sm danger" onclick="projectPage.deleteContract()">Delete</button>
                            `}
                        </div>
                    </section>
                    ${counterBlock}
                    ${signedBlock}
                </div>`;
            return;
        }

        area.innerHTML = `
            <div class="crm-card">
                ${statusRow}
                ${this.contractLinkHtml(contract)}
                ${!isSigned ? `
                <section class="invoice-section">
                    <h3>Contract</h3>
                    <div class="form-group">
                        <label for="contractTitle">Title</label>
                        <input type="text" id="contractTitle" value="${CRM.escapeHtml(contract.title || '')}">
                    </div>
                    <div class="contract-editor-toolbar" id="contractEditorToolbar"></div>
                    <div class="contract-editor" id="contractEditor" contenteditable="true">${contract.contentHtml || ''}</div>
                </section>
                <section class="invoice-section">
                    <div class="crm-actions-row">
                        <button class="primary-button" onclick="projectPage.saveContract()">Save Contract</button>
                        <button class="secondary-button" onclick="projectPage.markContractSigned()">Mark as signed</button>
                        <button class="secondary-button" onclick="document.getElementById('contractFileInput').click()">Upload signed PDF</button>
                        <input type="file" id="contractFileInput" accept="application/pdf" hidden onchange="projectPage.uploadContract(this.files[0])">
                        <a class="crm-btn-sm" href="/api/contracts/${contract._id}/pdf">Preview PDF</a>
                        <button class="crm-btn-sm" onclick="projectPage.openGenerateContractModal()">Regenerate from Quote</button>
                        <button class="crm-btn-sm danger" onclick="projectPage.deleteContract()">Delete</button>
                    </div>
                </section>
                ` : `
                <section class="invoice-section">
                    <h3>Contract</h3>
                    <div class="contract-editor contract-editor--locked">${contract.contentHtml || ''}</div>
                    <div class="crm-actions-row">
                        <a class="primary-button" style="text-decoration:none" href="/api/contracts/${contract._id}/pdf">Download Signed PDF</a>
                        ${sig.method === 'external' ? `
                            <button class="secondary-button" onclick="document.getElementById('contractFileInput').click()">Upload signed PDF</button>
                            <input type="file" id="contractFileInput" accept="application/pdf" hidden onchange="projectPage.uploadContract(this.files[0])">
                            <button class="crm-btn-sm danger" onclick="projectPage.deleteContract()">Delete</button>
                        ` : ''}
                    </div>
                </section>
                `}
                ${counterBlock}
                ${signedBlock}
            </div>`;

        if (!isSigned) {
            this.mountContractEditor();
        } else if (window.ContractEditor) {
            const preview = area.querySelector('.contract-editor');
            if (preview) {
                ContractEditor.applyFieldResponses?.(preview, contract.fieldResponses || []);
            }
        }
    }

    contractFilePreview(contract) {
        if (!contract?._id || !(contract.uploadedFile?.publicId || contract.uploadedFile?.localPath)) return '';
        const title = CRM.escapeHtml(contract.uploadedFile?.filename || 'Contract PDF');
        return `<iframe class="contract-pdf-frame" style="margin:16px 0" src="/api/contracts/${encodeURIComponent(contract._id)}/file" title="${title}"></iframe>`;
    }

    mountContractEditor() {
        const toolbar = document.getElementById('contractEditorToolbar');
        if (!toolbar || !window.ContractEditor) return;
        this.contractEditorApi = ContractEditor.mountToolbar(toolbar, {
            getEditorEl: () => document.getElementById('contractEditor')
        });
    }

    countersignBlock(contract) {
        const cs = contract.countersignature || {};

        if (cs.signedAt) {
            return `
                <section class="invoice-section">
                    <h3>Countersignature</h3>
                    <p class="crm-inline-note">
                        Countersigned by <strong>${CRM.escapeHtml(cs.name || '')}</strong>${cs.title ? `, ${CRM.escapeHtml(cs.title)}` : ''}
                        (${cs.method === 'drawn' ? 'drawn' : 'typed'} signature)
                        on ${CRM.escapeHtml(new Date(cs.signedAt).toLocaleString('en-US'))}.
                    </p>
                    ${cs.method === 'drawn' && cs.imageData
                        ? `<img class="contract-signature-image" src="${cs.imageData}" alt="Countersignature">`
                        : `<div class="contract-signature-typed">${CRM.escapeHtml(cs.name || '')}</div>`}
                </section>`;
        }

        return `
            <section class="invoice-section">
                <h3>Countersignature</h3>
                <p class="crm-inline-note">Sign on behalf of your company. This appears on the client's signing page and in the PDF.</p>
                <div class="crm-form-grid">
                    <div class="form-group">
                        <label for="csName">Full name</label>
                        <input type="text" id="csName" placeholder="Your full legal name"
                               oninput="document.getElementById('csPreview').textContent = this.value.trim() || '\u00a0'">
                    </div>
                    <div class="form-group">
                        <label for="csTitle">Title</label>
                        <input type="text" id="csTitle" placeholder="Owner, Managing Director">
                    </div>
                </div>
                <div class="typed-signature-preview" id="csPreview">&nbsp;</div>
                <div class="crm-actions-row">
                    <button class="primary-button" onclick="projectPage.countersign()">Countersign</button>
                </div>
            </section>`;
    }

    async countersign() {
        const contract = this.data.contract;
        if (!contract) return;
        const name = document.getElementById('csName').value.trim();
        if (!name) {
            showAlertModal('Please enter your full legal name.', 'error');
            return;
        }
        try {
            await CRM.api(`/api/contracts/${contract._id}/countersign`, {
                method: 'POST',
                body: {
                    name,
                    title: document.getElementById('csTitle').value.trim(),
                    method: 'typed'
                }
            });
            showToast?.('Contract countersigned', 'success');
            await this.load();
            this.showTab('contract');
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    execCmd(command, value = null) {
        if (this.contractEditorApi) {
            this.contractEditorApi.execCmd(command, value);
            return;
        }
        document.getElementById('contractEditor')?.focus();
        document.execCommand(command, false, value);
    }

    populateQuoteSelect(selectId, { includeBlank = false } = {}) {
        const select = document.getElementById(selectId);
        const options = this.data.quotes.map((q) =>
            `<option value="${CRM.escapeHtml(q.name)}">${CRM.escapeHtml(this.quoteTitle(q))} — ${CRM.money(q.quoteData?.total || 0, { cents: false })}</option>`);
        select.innerHTML = (includeBlank ? '<option value="">Blank invoice</option>' : '') + options.join('');
    }

    openGenerateContractModal() {
        if (this.data.quotes.length === 0) {
            showAlertModal('Link a quote to this project first — the contract is generated from the quote\'s services.', 'info');
            return;
        }
        this.populateQuoteSelect('generateContractQuote');
        document.getElementById('generateContractModal').style.display = 'flex';
    }

    closeGenerateContractModal() {
        document.getElementById('generateContractModal').style.display = 'none';
    }

    async generateContract() {
        const quoteName = document.getElementById('generateContractQuote').value;
        if (!quoteName) return;
        if (this.data.contract && this.data.contract.contentHtml) {
            const confirmed = await showConfirmModal(
                'Regenerating replaces the current contract text (your edits will be lost). Continue?',
                'Regenerate Contract', 'Regenerate'
            );
            if (!confirmed) return;
        }
        try {
            await CRM.api(`/api/projects/${this.projectId}/contract/generate`, { method: 'POST', body: { quoteName } });
            this.closeGenerateContractModal();
            showAlertModal('Contract generated from quote.', 'success', null, true);
            await this.reload();
            this.showTab('contract');
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async saveContract({ silent = false } = {}) {
        const contract = this.data.contract;
        if (!contract) return;
        try {
            await CRM.api(`/api/contracts/${contract._id}`, {
                method: 'PUT',
                body: {
                    title: document.getElementById('contractTitle')?.value ?? contract.title,
                    contentHtml: (window.ContractEditor
                        ? ContractEditor.getEditorHtml(document.getElementById('contractEditor'))
                        : document.getElementById('contractEditor')?.innerHTML) ?? contract.contentHtml
                }
            });
            if (!silent) showAlertModal('Contract saved.', 'success', null, true);
        } catch (error) {
            showAlertModal(error.message, 'error');
            throw error;
        }
    }

    docTrackingHtml(doc) {
        if (!doc) return '';
        const fmt = (d) => (d ? new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—');
        const emailOpened = (doc.emailLog || [])
            .filter((e) => e.openedAt)
            .map((e) => new Date(e.openedAt).getTime())
            .sort((a, b) => b - a)[0];
        return `<p class="crm-inline-note" style="margin:0 0 14px">
            Sent ${fmt(doc.sentAt)} · Viewed ${fmt(doc.firstViewedAt)}${doc.viewCount ? ` (${doc.viewCount})` : ''} · Email opened ${fmt(emailOpened || null)}
        </p>`;
    }

    async emailContract() {
        const contract = this.data.contract;
        if (!contract) return;
        const defaultEmail = this.data.project?.client?.email || '';
        const values = await showPromptModal({
            title: 'Send Contract',
            message: 'Email the signing link to your client.',
            confirmText: 'Send Email',
            fields: [{
                name: 'email',
                label: 'Recipient email',
                type: 'email',
                value: defaultEmail,
                required: true
            }]
        });
        if (!values?.email) return;
        try {
            if (contract.source === 'generated') {
                await this.saveContract({ silent: true });
            }
            const result = await CRM.api(`/api/contracts/${contract._id}/email`, {
                method: 'POST',
                body: { email: values.email }
            });
            await this.reload();
            this.showTab('contract');
            showAlertModal(
                `Contract emailed to <strong>${CRM.escapeHtml((result.emailedTo || [values.email]).join(', '))}</strong>.`,
                'success', 'Contract Sent', false, true
            );
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async sendContract() {
        const contract = this.data.contract;
        if (!contract) return;
        try {
            if (contract.source === 'generated') {
                await this.saveContract({ silent: true });
            }
            const result = await CRM.api(`/api/contracts/${contract._id}/send`, { method: 'POST' });
            await this.reload();
            this.showTab('contract');
            const copied = await CRM.copyToClipboard(result.link);
            showAlertModal(
                `Signing link ready${copied ? ' (copied to clipboard)' : ''}:<br><code>${CRM.escapeHtml(result.link)}</code><br><br>Share this link with your client to collect their signature.`,
                'success', 'Contract Ready to Sign', false, true
            );
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async deleteContract() {
        const confirmed = await showConfirmModal('Delete this contract? This cannot be undone.', 'Delete Contract', 'Delete');
        if (!confirmed) return;
        try {
            await CRM.api(`/api/contracts/${this.data.contract._id}`, { method: 'DELETE' });
            await this.reload();
            this.showTab('contract');
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async uploadContract(file) {
        if (!file) return;
        const current = this.data.contract;
        if (current && current.source !== 'external') {
            const confirmed = await showConfirmModal(
                'This PDF will be filed as signed outside LumQuote and will replace the contract on this project.',
                'Upload Signed PDF',
                'Upload'
            );
            if (!confirmed) {
                const input = document.getElementById('contractFileInput');
                if (input) input.value = '';
                return;
            }
        }
        this.readContractPdf(file, async (fileData, filename) => {
            await CRM.api(`/api/projects/${this.projectId}/contract/upload`, {
                method: 'POST',
                body: { fileData, filename }
            });
            showAlertModal('Signed contract filed. The project is marked contract signed.', 'success', null, true);
            await this.reload();
            this.showTab('contract');
        });
    }

    async markContractSigned() {
        const hasContract = !!this.data.contract;
        const confirmed = await showConfirmModal(
            hasContract
                ? 'Mark this contract as signed? This records that it was signed outside LumQuote and moves the project to Contract Signed.'
                : 'Mark this project’s contract as signed? This records that it was signed outside LumQuote. You can upload the PDF later.',
            'Mark as Signed',
            'Mark as Signed'
        );
        if (!confirmed) return;
        try {
            await CRM.api(`/api/projects/${this.projectId}/contract/mark-signed`, { method: 'POST' });
            showAlertModal('Contract marked as signed.', 'success', null, true);
            await this.reload();
            this.showTab('contract');
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    readContractPdf(file, onReady) {
        const input = document.getElementById('contractFileInput');
        const externalInput = document.getElementById('externalContractFileInput');
        if (input) input.value = '';
        if (externalInput) externalInput.value = '';
        if (!file) return;
        const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
        if (!isPdf) {
            showAlertModal('Please choose a PDF file.', 'error');
            return;
        }
        if (file.size > 15 * 1024 * 1024) {
            showAlertModal('Contract PDF must be 15 MB or smaller.', 'error');
            return;
        }
        const reader = new FileReader();
        reader.onload = async () => {
            try {
                await onReady(reader.result, file.name);
            } catch (error) {
                showAlertModal(error.message, 'error');
            }
        };
        reader.readAsDataURL(file);
    }

    copyLink(link, buttonEl) {
        CRM.copyToClipboard(link).then((ok) => {
            if (ok && buttonEl) {
                const original = buttonEl.textContent;
                buttonEl.textContent = 'Copied!';
                setTimeout(() => { buttonEl.textContent = original; }, 1600);
            }
        });
    }

    // ---------- Invoices tab ----------

    renderInvoices() {
        const area = document.getElementById('invoicesListArea');
        const { invoices } = this.data;
        if (invoices.length === 0) {
            area.innerHTML = `<div class="crm-empty"><p>No invoices yet. Create one from a quote or start blank.</p></div>`;
            return;
        }
        area.innerHTML = `
            <div class="crm-table-scroll">
            <table class="crm-table">
                <thead><tr>
                    <th>Invoice #</th>
                    <th>Status</th>
                    <th class="col-fold-sm">Issued</th>
                    <th class="col-fold-sm">Due</th>
                    <th class="num">Total</th>
                    <th></th>
                </tr></thead>
                <tbody>
                    ${invoices.map((inv) => {
                        const issued = CRM.formatDate(inv.issueDate) || '';
                        const dueDate = CRM.effectiveDueDate(inv);
                        const due = CRM.formatDate(dueDate) || '';
                        const overdue = CRM.isInvoiceOverdue(inv);
                        const paidMeta = inv.amountPaid > 0 ? `Paid ${CRM.money(inv.amountPaid)}` : '';
                        const metaHtml = CRM.listRowMeta([
                            issued ? `Issued ${CRM.escapeHtml(issued)}` : '',
                            due ? `${overdue ? 'Overdue' : 'Due'} ${CRM.escapeHtml(due)}` : '',
                            paidMeta
                        ]);
                        const id = CRM.escapeJs(String(inv._id));
                        const editable = inv.status !== 'void';
                        const shareable = editable && !!inv.publicToken;
                        const removable = inv.status === 'draft' || inv.status === 'sent';
                        const item = (action, label, danger = false) =>
                            `<button type="button" class="overflow-menu-item${danger ? ' danger' : ''}" onclick="projectPage.invoiceRowAction('${action}', '${id}')">${label}</button>`;
                        const menu = `
                            <div class="quote-overflow-menu table-overflow-menu">
                                <button type="button" class="quote-overflow-btn" onclick="projectPage.toggleInvoiceRowMenu(event)" aria-label="Actions for ${CRM.escapeHtml(inv.invoiceNumber)}" aria-haspopup="true">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                                        <circle cx="12" cy="12" r="1"></circle>
                                        <circle cx="12" cy="5" r="1"></circle>
                                        <circle cx="12" cy="19" r="1"></circle>
                                    </svg>
                                </button>
                                <div class="quote-overflow-dropdown list-overflow-dropdown" style="display: none;">
                                    ${editable ? item('edit', 'Edit') : ''}
                                    ${shareable ? item('copy', 'Copy client link') : ''}
                                    ${shareable ? item('open', 'Open client page') : ''}
                                    ${item('pdf', 'Download PDF')}
                                    ${removable ? item('remove', inv.status === 'draft' ? 'Delete' : 'Void', true) : ''}
                                </div>
                            </div>`;
                        return `
                        <tr${editable ? ` class="is-clickable" onclick="projectPage.editInvoice('${id}')"` : ''}>
                            <td>
                                <div class="list-row-primary">
                                    <div>
                                        <strong>${CRM.escapeHtml(inv.invoiceNumber)}</strong>
                                        ${inv.subtitle ? `<br><span class="crm-inline-note">${CRM.escapeHtml(inv.subtitle)}</span>` : ''}
                                    </div>
                                    ${metaHtml}
                                </div>
                            </td>
                            <td>${CRM.invoiceStatusChip(inv)}</td>
                            <td class="col-fold-sm">${CRM.escapeHtml(CRM.formatDate(inv.issueDate) || '—')}</td>
                            <td class="col-fold-sm${overdue ? ' invoice-due--overdue' : ''}">${CRM.escapeHtml(due || '—')}</td>
                            <td class="num">${CRM.money(inv.total)}</td>
                            <td class="actions-cell" onclick="event.stopPropagation()">${menu}</td>
                        </tr>`;
                    }).join('')}
                </tbody>
            </table>
            </div>`;
    }

    // ----- Invoice row menu (same pattern as the projects list) -----

    closeInvoiceRowMenus() {
        if (window.AppA11y?.closeAllOverflowMenus) {
            window.AppA11y.closeAllOverflowMenus(false);
            return;
        }
        document.querySelectorAll('#invoicesListArea .quote-overflow-dropdown').forEach((dd) => {
            dd.style.display = 'none';
        });
    }

    toggleInvoiceRowMenu(event) {
        event.stopPropagation();
        const menu = event.target.closest('.quote-overflow-menu');
        const dropdown = menu?.querySelector('.quote-overflow-dropdown');
        if (!dropdown) return;

        const isOpen = dropdown.style.display === 'block';
        this.closeInvoiceRowMenus();
        if (isOpen) return;

        // Fixed positioning so the dropdown escapes the table's scroll container
        const rect = menu.querySelector('.quote-overflow-btn').getBoundingClientRect();
        dropdown.style.display = 'block';
        dropdown.style.position = 'fixed';
        dropdown.style.minWidth = '180px';
        dropdown.style.zIndex = '1000';
        dropdown.style.top = `${rect.bottom + 4}px`;
        dropdown.style.left = 'auto';
        dropdown.style.right = `${window.innerWidth - rect.right}px`;

        const close = (e) => {
            if (e.target.closest?.('.quote-overflow-menu')) return;
            this.closeInvoiceRowMenus();
            document.removeEventListener('click', close);
            window.removeEventListener('scroll', close, true);
        };
        setTimeout(() => {
            document.addEventListener('click', close);
            window.addEventListener('scroll', close, true);
        }, 0);
    }

    async invoiceRowAction(action, invoiceId) {
        this.closeInvoiceRowMenus();
        const inv = (this.data?.invoices || []).find((row) => String(row._id) === String(invoiceId));
        if (!inv) return;
        if (action === 'edit') {
            await this.editInvoice(inv._id);
        } else if (action === 'copy') {
            const ok = await CRM.copyToClipboard(`${window.location.origin}/invoice/${inv.publicToken}`);
            if (ok) window.showToast?.('Client link copied', 'success');
            else showAlertModal('Could not copy the link. Open the client page and copy it from the address bar.', 'error');
        } else if (action === 'open') {
            window.open(`/invoice/${encodeURIComponent(inv.publicToken)}`, '_blank', 'noopener');
        } else if (action === 'pdf') {
            window.location.href = `/api/invoices/${inv._id}/pdf`;
        } else if (action === 'remove') {
            await this.voidOrDeleteInvoice(inv._id, inv.status);
        }
    }

    openCreateInvoiceModal() {
        this.populateQuoteSelect('createInvoiceQuote', { includeBlank: true });
        document.getElementById('createInvoiceModal').style.display = 'flex';
    }

    closeCreateInvoiceModal() {
        document.getElementById('createInvoiceModal').style.display = 'none';
    }

    async createInvoice() {
        const quoteName = document.getElementById('createInvoiceQuote').value;
        try {
            const invoice = await CRM.api(`/api/projects/${this.projectId}/invoices`, {
                method: 'POST',
                body: quoteName ? { quoteName } : {}
            });
            this.closeCreateInvoiceModal();
            await this.reload();
            this.showTab('invoices');
            this.editInvoice(invoice._id);
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async invoiceFromQuote(quoteName) {
        try {
            const invoice = await CRM.api(`/api/projects/${this.projectId}/invoices`, {
                method: 'POST',
                body: { quoteName }
            });
            await this.reload();
            this.showTab('invoices');
            this.editInvoice(invoice._id);
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async editInvoice(invoiceId) {
        try {
            this.editingInvoice = await CRM.api(`/api/invoices/${invoiceId}`);
            this.renderInvoiceEditor();
            document.getElementById('invoiceEditorArea').scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    closeInvoiceEditor() {
        this.editingInvoice = null;
        document.getElementById('invoiceEditorArea').innerHTML = '';
    }

    partyFields(prefix, party) {
        return `
            <div class="form-group">
                <label>Name</label>
                <input type="text" id="${prefix}Name" value="${CRM.escapeHtml(party.name || '')}">
            </div>
            <div class="form-group">
                <label>Company</label>
                <input type="text" id="${prefix}Company" value="${CRM.escapeHtml(party.company || '')}">
            </div>
            <div class="form-group">
                <label>Email</label>
                <input type="email" id="${prefix}Email" value="${CRM.escapeHtml(party.email || '')}">
            </div>
            <div class="form-group">
                <label>Phone</label>
                <input type="tel" id="${prefix}Phone" value="${CRM.escapeHtml(party.phone || '')}">
            </div>
            <div class="form-group form-group--full">
                <label>Address</label>
                <textarea id="${prefix}Address" rows="2">${CRM.escapeHtml(party.address || '')}</textarea>
            </div>`;
    }

    invoiceLinkHtml(inv) {
        const canShare = inv.status !== 'void';
        if (!inv.publicToken) {
            return `
                <section class="invoice-section">
                    <h3>Client link</h3>
                    <p class="crm-inline-note">Create a link when the client should view and pay this invoice.</p>
                    ${canShare ? `<button type="button" class="secondary-button" onclick="projectPage.sendInvoice()">Create client link</button>` : ''}
                </section>`;
        }
        const url = `${window.location.origin}/invoice/${inv.publicToken}`;
        return `
            <section class="invoice-section">
                <h3>Client link</h3>
                <div class="invoice-share-link">
                    <input type="text" readonly value="${CRM.escapeHtml(url)}" aria-label="Client invoice link" onclick="this.select()">
                    <button type="button" class="crm-btn-sm" onclick="projectPage.copyLink('${CRM.escapeJs(url)}', this)">Copy link</button>
                    <a class="crm-btn-sm" href="/invoice/${CRM.escapeHtml(inv.publicToken)}" target="_blank" rel="noopener noreferrer">Open</a>
                    ${canShare ? `<button type="button" class="crm-btn-sm primary" onclick="projectPage.emailInvoice()">Email client</button>` : ''}
                </div>
                ${this.docTrackingHtml(inv)}
            </section>`;
    }

    invoicePaymentSummaryHtml(inv) {
        const paid = Number(inv?.amountPaid) || 0;
        if (paid <= 0.009) return '';
        const items = inv?.lineItems || [];
        const subtotal = items.reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0), 0);
        const discountEl = document.getElementById('invDiscount');
        const discount = discountEl
            ? (Number(discountEl.value) || 0)
            : (Number(inv.discountAmount) || 0);
        const total = Math.max(0, Math.round((subtotal - discount) * 100) / 100);
        const remaining = Math.max(0, Math.round((total - paid) * 100) / 100);
        return `
            <div class="invoice-payment-summary" id="invoicePaymentSummary">
                <p class="crm-inline-note" style="margin:10px 0 0">
                    <strong>${CRM.money(paid)}</strong> already paid is kept as recorded.
                    ${remaining > 0.009
                        ? ` Remaining balance after save: <strong>${CRM.money(remaining)}</strong>.`
                        : ' This invoice is covered in full.'}
                    ${remaining > 0.009 && !inv.paymentPlan?.enabled
                        ? ' It is saved as its own payment, due on the due date below if that date is today or later, otherwise due immediately.'
                        : ''}
                </p>
            </div>`;
    }

    renderInvoiceEditor() {
        const inv = this.editingInvoice;
        const area = document.getElementById('invoiceEditorArea');
        if (!inv) { area.innerHTML = ''; return; }
        const planOn = !!inv.paymentPlan?.enabled;

        area.innerHTML = `
            <div class="crm-card" id="invoiceEditorCard">
                <div class="crm-card-header">
                    <h3>Edit ${CRM.escapeHtml(inv.invoiceNumber)}</h3>
                    <div class="crm-actions-row" style="margin-top:0">
                        ${CRM.invoiceStatusChip(inv)}
                        <button class="crm-btn-sm" onclick="projectPage.closeInvoiceEditor()">Close</button>
                    </div>
                </div>

                ${this.invoiceLinkHtml(inv)}

                <section class="invoice-section">
                    <h3>Invoice details</h3>
                    <div class="crm-form-grid">
                        <div class="form-group">
                            <label>Text under invoice number</label>
                            <input type="text" id="invSubtitle" value="${CRM.escapeHtml(inv.subtitle || '')}" placeholder="e.g., ${CRM.escapeHtml(this.data.project.name)}">
                        </div>
                        <div class="form-group">
                            <label>Issue date</label>
                            <input type="date" id="invIssueDate" value="${CRM.escapeHtml(inv.issueDate || '')}">
                        </div>
                        <div class="form-group form-group--full">
                            <label>Note at top of invoice</label>
                            <textarea id="invHeaderNote" rows="2" placeholder="Optional message shown above the line items">${CRM.escapeHtml(inv.headerNote || '')}</textarea>
                        </div>
                    </div>
                </section>

                <section class="invoice-section">
                    <div class="invoice-parties">
                        <div>
                            <h3>Bill to</h3>
                            <div class="crm-form-grid">${this.partyFields('invTo', inv.to || {})}</div>
                        </div>
                        <div>
                            <h3>From</h3>
                            <div class="crm-form-grid">${this.partyFields('invFrom', inv.from || {})}</div>
                        </div>
                    </div>
                </section>

                <section class="invoice-section">
                    <h3>Line items</h3>
                    <div class="invoice-items-scroll">
                    <table class="crm-table invoice-items-table">
                        <thead><tr>
                            <th class="col-day">Day</th>
                            <th class="col-desc">Description</th>
                            <th class="col-detail">Detail</th>
                            <th class="col-qty num">Qty</th>
                            <th class="col-price num">Unit Price</th>
                            <th class="col-amount num">Amount</th>
                            <th class="col-remove"></th>
                        </tr></thead>
                        <tbody id="invoiceItemsBody"></tbody>
                    </table>
                    </div>
                    <button class="crm-btn-sm" style="margin-top:8px" onclick="projectPage.addInvoiceLine()">+ Add Line</button>
                    <div class="invoice-totals">
                        <div class="row"><span>Subtotal</span><span id="invSubtotalDisplay">$0.00</span></div>
                        <div class="row">
                            <span>Discount</span>
                            <span>-$<input type="number" id="invDiscount" min="0" step="0.01" value="${inv.discountAmount || 0}"
                                style="width:90px;text-align:right;border:1px solid var(--color-border);border-radius:4px;padding:2px 6px"
                                oninput="projectPage.recalcInvoiceTotals()"></span>
                        </div>
                        <div class="row grand"><span>Total</span><span id="invTotalDisplay">$0.00</span></div>
                    </div>
                    ${this.invoicePaymentSummaryHtml(inv)}
                </section>

                <section class="invoice-section">
                    <h3>When payment is due</h3>
                    <div id="ppBox"></div>
                    <div id="invoiceFullDue" class="invoice-full-due" ${planOn ? 'hidden' : ''}>
                        <div class="form-group">
                            <label>Due date</label>
                            <input type="date" id="invDueDate" value="${CRM.escapeHtml(inv.dueDate || '')}">
                        </div>
                        <div class="invoice-reminder-block" id="invoiceReminderBlock">
                            ${this.reminderEditorHtml(inv.reminders, 'invoice', null)}
                        </div>
                    </div>
                </section>

                <section class="invoice-section">
                    <div class="form-group">
                        <label>Note at bottom of invoice</label>
                        <textarea id="invFooterNote" rows="2" placeholder="Payment terms or a thank-you">${CRM.escapeHtml(inv.footerNote || '')}</textarea>
                    </div>
                    <div class="crm-actions-row">
                        <button class="primary-button" onclick="projectPage.saveInvoice()">Save Invoice</button>
                        ${inv.status !== 'void' ? `
                        <button type="button" class="secondary-button" onclick="projectPage.openInvoiceInQuoteEditor('${inv._id}')">Open in Quote Editor</button>` : ''}
                        <a class="crm-btn-sm" href="/api/invoices/${inv._id}/pdf">Download PDF</a>
                    </div>
                </section>

                ${this.recordPaymentSectionHtml(inv)}
            </div>`;

        this.renderInvoiceLines();
        this.renderPaymentPlan();
    }

    todayYmd() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    paidOnLabel(paidAt) {
        const formatted = CRM.formatDate(paidAt);
        return formatted ? ` on ${formatted}` : '';
    }

    installmentPaidViaStripe(inst, invoice) {
        const source = invoice || this.editingInvoice;
        if (inst?.stripePaymentIntentId) return true;
        if (!source?.stripePaymentIntentId || !inst?.paidAt || !source.paidAt) return false;
        const paidAt = new Date(inst.paidAt).getTime();
        const invoicePaidAt = new Date(source.paidAt).getTime();
        return Number.isFinite(paidAt) && Number.isFinite(invoicePaidAt) && Math.abs(paidAt - invoicePaidAt) < 5000;
    }

    installmentPayments(inst) {
        const stored = Array.isArray(inst?.payments)
            ? inst.payments.filter((p) => Number(p.amount) > 0)
            : [];
        if (stored.length) return stored;
        if (inst?.status === 'paid' && Number(inst.amount) > 0) {
            return [{
                amount: inst.amount,
                paidAt: inst.paidAt,
                paymentMethod: inst.paymentMethod || '',
                paymentNote: inst.paymentNote || '',
                stripePaymentIntentId: inst.stripePaymentIntentId || null
            }];
        }
        return [];
    }

    installmentReceived(inst) {
        const received = this.installmentPayments(inst)
            .reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
        return Math.round(received * 100) / 100;
    }

    installmentRemaining(inst) {
        const remaining = (Number(inst?.amount) || 0) - this.installmentReceived(inst);
        return Math.max(0, Math.round(remaining * 100) / 100);
    }

    paymentViaStripe(payment, inst, invoice) {
        if (payment?.stripePaymentIntentId) return true;
        if (payment?.paymentMethod) return false;
        return this.installmentPaidViaStripe(inst, invoice);
    }

    /** Pass removeFrom ({ invoiceId, installmentIndex }) to put a Remove button on each payment. */
    paymentLinesHtml(inst, invoice, removeFrom = null) {
        return this.installmentPayments(inst).map((payment, paymentIndex) => {
            const stripe = this.paymentViaStripe(payment, inst, invoice);
            const when = this.paidOnLabel(payment.paidAt);
            const methodLabel = CRM.paymentMethodLabel(payment.paymentMethod);
            const label = stripe ? `Stripe${when}` : `${methodLabel || 'Recorded'}${when}`;
            const tone = stripe ? 'paid' : 'recorded';
            const title = stripe
                ? 'Paid by the client through the invoice link'
                : (payment.paymentNote || 'Marked paid by staff');
            const note = !stripe && String(payment.paymentNote || '').trim()
                ? `<div class="crm-inline-note" style="margin-top:2px">${CRM.escapeHtml(payment.paymentNote)}</div>`
                : '';
            const remove = removeFrom
                ? `<button type="button" class="crm-btn-sm danger" style="margin-left:8px" title="Take this payment off the invoice"
                    onclick="projectPage.removePayment('${removeFrom.invoiceId}', ${removeFrom.installmentIndex}, ${paymentIndex})">Remove</button>`
                : '';
            return `<div style="margin-top:4px">
                <span class="crm-chip crm-chip--${tone}" title="${CRM.escapeHtml(title)}">${CRM.escapeHtml(label)}</span>
                <span style="margin-left:6px">${CRM.money(payment.amount)}</span>
                ${remove}
                ${note}
            </div>`;
        }).join('');
    }

    /** A bank transfer the client started that has not cleared. Shown so nobody chases or double-records it. */
    pendingPaymentsNoteHtml(inv) {
        const pending = CRM.pendingBankPayments(inv);
        if (!pending.length) return '';
        const lines = pending.map((entry) => {
            const amount = Number(entry.amount) > 0 ? `<strong>${CRM.money(entry.amount)}</strong>` : 'A payment';
            const target = entry.label
                ? ` for ${CRM.escapeHtml(entry.label)}`
                : (entry.installmentIndex == null ? ' for the remaining balance' : '');
            const started = CRM.formatDate(entry.startedAt);
            return `${amount}${target}${started ? `, started ${CRM.escapeHtml(started)}` : ''}`;
        }).join('; ');
        return `
            <p class="crm-inline-note" style="margin:0 0 14px">
                <span class="crm-chip crm-chip--recorded">Bank transfer processing</span>
                ${lines}. It is not counted as paid until it clears, usually within a few business days.
                Reminder emails for it are paused, and the client cannot pay it a second time online.
            </p>`;
    }

    removedPaymentsHtml(inv) {
        const removed = inv?.removedPayments || [];
        if (!removed.length) return '';
        const rows = removed.map((payment) => {
            const how = payment.stripePaymentIntentId
                ? 'Stripe'
                : (CRM.paymentMethodLabel(payment.paymentMethod) || 'Recorded');
            const removedOn = CRM.formatDate(payment.removedAt);
            return `<div class="crm-inline-note" style="margin-top:4px">
                ${CRM.money(payment.amount)} · ${CRM.escapeHtml(how)}${CRM.escapeHtml(this.paidOnLabel(payment.paidAt))}${payment.installmentLabel ? ` · ${CRM.escapeHtml(payment.installmentLabel)}` : ''}
                — removed${removedOn ? ` ${CRM.escapeHtml(removedOn)}` : ''}${payment.removedBy ? ` by ${CRM.escapeHtml(payment.removedBy)}` : ''}${payment.reason ? `: ${CRM.escapeHtml(payment.reason)}` : ''}
            </div>`;
        }).join('');
        return `
            <div style="margin-top:14px">
                <div class="crm-inline-note"><strong>Removed payments</strong> (not counted toward this invoice)</div>
                ${rows}
            </div>`;
    }

    async promptManualPayment(title, message, amountOptions) {
        const editable = !!(amountOptions && typeof amountOptions === 'object' && amountOptions.editable);
        const maxAmount = editable ? Math.round(Number(amountOptions.amount) * 100) / 100 : 0;
        const amountValue = editable
            ? String(maxAmount)
            : (typeof amountOptions === 'string' ? amountOptions : CRM.money(amountOptions?.amount || 0));
        const values = await showPromptModal({
            title,
            message,
            confirmText: editable ? 'Record payment' : 'Mark Paid',
            fields: [
                editable
                    ? {
                        name: 'amount',
                        label: 'Amount received',
                        type: 'number',
                        value: amountValue,
                        min: '0.01',
                        max: String(maxAmount),
                        step: '0.01',
                        required: true
                    }
                    : {
                        name: 'amount',
                        label: 'Amount',
                        type: 'text',
                        value: amountValue,
                        readonly: true,
                        required: false
                    },
                {
                    name: 'paidDate',
                    label: 'Payment date',
                    type: 'date',
                    value: this.todayYmd(),
                    required: true
                },
                {
                    name: 'paymentMethod',
                    label: 'Method',
                    type: 'select',
                    required: true,
                    options: [
                        { value: '', label: 'Choose a method' },
                        { value: 'cash', label: 'Cash' },
                        { value: 'check', label: 'Check' },
                        { value: 'etransfer', label: 'e-Transfer' },
                        { value: 'other', label: 'Other' }
                    ]
                },
                {
                    name: 'paymentNote',
                    label: 'Description',
                    type: 'textarea',
                    required: false,
                    maxLength: 500,
                    placeholder: 'Check number, reference, or note'
                }
            ]
        });
        if (!values || !values.paidDate || !values.paymentMethod) return null;
        if (editable) {
            const amount = Math.round(Number(values.amount) * 100) / 100;
            if (!Number.isFinite(amount) || amount <= 0 || amount - maxAmount > 0.009) {
                showAlertModal(`Enter an amount up to ${CRM.money(maxAmount)}.`, 'error');
                return null;
            }
            values.amount = amount;
        }
        return values;
    }

    recordPaymentSectionHtml(inv) {
        if (!inv || inv.status === 'draft' || inv.status === 'void') {
            return '';
        }

        const plan = inv.paymentPlan;
        const installments = plan?.enabled ? (plan.installments || []) : [];
        const hasPlan = installments.length > 0;

        if (inv.status === 'paid') {
            const methodLabel = !hasPlan ? CRM.paymentMethodLabel(inv.paymentMethod) : '';
            const how = !hasPlan && inv.stripePaymentIntentId
                ? ' online'
                : (methodLabel ? ` by ${inv.paymentMethod === 'etransfer' ? 'e-transfer' : methodLabel.toLowerCase()}` : '');
            const paidLine = inv.paidAt
                ? `Paid in full${how}${this.paidOnLabel(inv.paidAt)}.`
                : `Paid in full${how}.`;
            const fullNote = !hasPlan && inv.paymentNote && !inv.stripePaymentIntentId
                ? `<p class="crm-inline-note" style="margin:6px 0 0">${CRM.escapeHtml(inv.paymentNote)}</p>`
                : '';
            const installmentRows = hasPlan
                ? `<div class="invoice-record-installments" style="margin-top:10px">
                    ${installments.map((inst, i) => {
                        const label = CRM.escapeHtml(inst.label || `Payment ${i + 1}`);
                        const amount = CRM.money(inst.amount || 0);
                        return `<div class="pp-row-static">
                            <strong>${label}</strong> — ${amount}
                            ${this.paymentLinesHtml(inst, inv, { invoiceId: inv._id, installmentIndex: i })}
                        </div>`;
                    }).join('')}
                </div>`
                : '';
            const removeFull = hasPlan ? '' : `
                <button type="button" class="crm-btn-sm danger" style="margin-left:8px" title="Take this payment off the invoice"
                    onclick="projectPage.removePayment('${inv._id}', null, 0)">Remove payment</button>`;
            return `
                <div class="invoice-section invoice-record-payment">
                    <h3>Payment</h3>
                    <p class="crm-inline-note" style="margin:0">${CRM.escapeHtml(paidLine)}${removeFull}</p>
                    ${fullNote}
                    ${installmentRows}
                    ${this.removedPaymentsHtml(inv)}
                </div>`;
        }

        let installmentRows = '';
        if (hasPlan) {
            installmentRows = `
                <div class="invoice-record-installments">
                    ${installments.map((inst, i) => {
                        const label = CRM.escapeHtml(inst.label || `Payment ${i + 1}`);
                        const amount = CRM.money(inst.amount || 0);
                        const remaining = this.installmentRemaining(inst);
                        const stillDue = inst.status === 'partial'
                            ? `<div class="crm-inline-note" style="margin-top:2px">${CRM.money(remaining)} still due</div>`
                            : '';
                        const removeFrom = { invoiceId: inv._id, installmentIndex: i };
                        if (inst.status === 'paid') {
                            return `<div class="pp-row-static">
                                <strong>${label}</strong> — ${amount}
                                ${this.paymentLinesHtml(inst, inv, removeFrom)}
                            </div>`;
                        }
                        return `<div class="pp-row-static" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:space-between">
                            <div>
                                <strong>${label}</strong> — ${amount}
                                ${this.paymentLinesHtml(inst, inv, removeFrom)}
                                ${stillDue}
                            </div>
                            <button type="button" class="crm-btn-sm primary" onclick="projectPage.markInstallmentPaid('${inv._id}', ${i})">Record payment</button>
                        </div>`;
                    }).join('')}
                </div>`;
        }

        const remaining = Math.max(0, (Number(inv.total) || 0) - (Number(inv.amountPaid) || 0));
        return `
            <div class="invoice-section invoice-record-payment">
                <h3>Record a payment</h3>
                ${this.pendingPaymentsNoteHtml(inv)}
                <p class="crm-inline-note" style="margin:0 0 14px">
                    For payments received outside Stripe.
                    ${hasPlan
                        ? 'Record the amount received on an installment. You can record less than the scheduled amount, or mark the invoice paid in full.'
                        : 'Marks the invoice paid in full.'}
                    ${remaining > 0 ? ` Balance due: <strong>${CRM.money(remaining)}</strong>.` : ''}
                </p>
                ${installmentRows}
                <div class="crm-actions-row" style="margin-top:12px">
                    <button type="button" class="secondary-button" onclick="projectPage.markInvoicePaid('${inv._id}')">
                        Mark invoice paid in full
                    </button>
                </div>
                ${this.removedPaymentsHtml(inv)}
            </div>`;
    }

    // ---------- Payment plan editor ----------

    getEditorTotal() {
        const items = this.editingInvoice?.lineItems || [];
        const subtotal = items.reduce((sum, item) => sum + (item.quantity || 0) * (item.unitPrice || 0), 0);
        const discount = Number(document.getElementById('invDiscount')?.value) || 0;
        return Math.max(0, subtotal - discount);
    }

    planHasPaidInstallment() {
        return (this.editingInvoice?.paymentPlan?.installments || []).some((i) => this.installmentLocked(i));
    }

    /** Money has been received on this payment, so its dollar amount no longer moves. */
    installmentLocked(inst) {
        return !!inst && (inst.status === 'paid' || inst.status === 'partial'
            || (Array.isArray(inst.payments) && inst.payments.some((p) => Number(p.amount) > 0)));
    }

    /** A one-payment invoice with money on it. The server splits it when a balance is added. */
    paidWithoutPlan() {
        const inv = this.editingInvoice;
        return !!inv && !inv.paymentPlan?.enabled && (Number(inv.amountPaid) || 0) > 0.009;
    }

    /**
     * Locked payments keep their dollar amount, so their share changes with the total.
     * When the total moves, scale the unpaid payments to fill what is left.
     * Mirrors rebalancePendingPercents in lib/crm-routes.js. Returns true if a percent changed.
     */
    rebalancePlanPercents() {
        const inv = this.editingInvoice;
        const rows = inv?.paymentPlan?.installments || [];
        const locked = rows.filter((inst) => this.installmentLocked(inst));
        if (!locked.length) return false;
        const round = (n) => Math.round(n * 100) / 100;
        const total = round(this.getEditorTotal());
        let changed = false;
        locked.forEach((inst) => {
            const share = total > 0 ? round(((Number(inst.amount) || 0) / total) * 100) : 0;
            if (inst.percent !== share) changed = true;
            inst.percent = share;
        });
        // Only when the total moved, so percents typed by hand are not rewritten mid-edit.
        if (inv.planBalancedTotal === total) return changed;
        inv.planBalancedTotal = total;
        const pending = rows.filter((inst) => !this.installmentLocked(inst));
        if (!pending.length) {
            const lockedAmount = round(locked.reduce((sum, inst) => sum + (Number(inst.amount) || 0), 0));
            if (total - lockedAmount <= 0.02) return changed;
            // Every payment is settled and the total went up. Show the new balance as a row
            // so its due date can be set before saving (the server adds the same row if it is missing).
            const extra = {
                label: 'Additional balance', percent: 0, dueType: 'immediate', dueDate: null,
                anchor: 'project_start', offsetDays: 0, sourceIndex: null, reminders: [{ daysBefore: 0 }]
            };
            rows.push(extra);
            pending.push(extra);
        }
        const target = Math.max(0, round(100 - round(locked.reduce((sum, inst) => sum + inst.percent, 0))));
        const pendingSum = pending.reduce((sum, inst) => sum + Math.max(0, Number(inst.percent) || 0), 0);
        if (Math.abs(pendingSum - target) <= 0.01) return changed;
        let allocated = 0;
        pending.forEach((inst, i) => {
            const isLast = i === pending.length - 1;
            const share = isLast
                ? round(target - allocated)
                : round(pendingSum > 0 ? target * (Math.max(0, Number(inst.percent) || 0) / pendingSum) : 0);
            inst.percent = Math.max(0, share);
            allocated = round(allocated + inst.percent);
        });
        return true;
    }

    /** Dollar amount of each payment, worked out the way the server does on save. */
    planAmounts() {
        const rows = this.editingInvoice?.paymentPlan?.installments || [];
        const round = (n) => Math.round(n * 100) / 100;
        const total = round(this.getEditorTotal());
        const lockedSum = round(rows.reduce((sum, inst) => (
            sum + (this.installmentLocked(inst) ? (Number(inst.amount) || 0) : 0)
        ), 0));
        const percentSum = rows.reduce((sum, inst) => sum + (Number(inst.percent) || 0), 0);
        let lastPending = -1;
        rows.forEach((inst, i) => { if (!this.installmentLocked(inst)) lastPending = i; });
        // With locked payments and a valid plan, the last unpaid payment takes whatever is left.
        const absorb = lockedSum > 0 && Math.abs(percentSum - 100) <= 0.05;
        let allocated = 0;
        return rows.map((inst, i) => {
            if (this.installmentLocked(inst)) return Number(inst.amount) || 0;
            if (absorb && i === lastPending) return Math.max(0, round(total - lockedSum - allocated));
            const amount = round(total * ((Number(inst.percent) || 0) / 100));
            allocated = round(allocated + amount);
            return amount;
        });
    }

    paidInstallmentHtml(inst, i) {
        const label = CRM.escapeHtml(inst.label || 'Payment');
        const remaining = this.installmentRemaining(inst);
        const stillDue = inst.status === 'partial'
            ? `<div class="crm-inline-note" style="margin-top:2px">${CRM.money(remaining)} still due</div>`
            : '';
        return `
            <div class="pp-row-static">
                <strong>${label}</strong> — ${CRM.money(inst.amount)} (${Number(inst.percent) || 0}% of total)
                ${this.paymentLinesHtml(inst)}
                ${stillDue}
                ${inst.status === 'partial' ? this.reminderEditorHtml(inst.reminders, 'installment', i) : ''}
            </div>`;
    }

    renderPaymentPlan() {
        const box = document.getElementById('ppBox');
        if (!box) return;
        const plan = this.editingInvoice.paymentPlan || { enabled: false, installments: [] };
        this.editingInvoice.paymentPlan = plan;
        plan.installments.forEach((inst, i) => {
            if (inst.sourceIndex === undefined) inst.sourceIndex = i;
        });

        const hasPaid = this.planHasPaidInstallment();
        const splitOn = !!(plan.enabled || hasPaid);
        // Once money is recorded, the invoice cannot change between one payment and split payments.
        const modeLocked = hasPaid || this.paidWithoutPlan();
        let html = `
            <div class="due-mode" role="radiogroup" aria-label="How this invoice is paid">
                <label class="due-mode-option">
                    <input type="radio" name="invoiceDueMode" ${splitOn ? '' : 'checked'} ${modeLocked ? 'disabled' : ''} onchange="if (this.checked) projectPage.togglePaymentPlan(false)">
                    <span>
                        <strong>One payment</strong>
                        <span class="due-mode-hint">The full balance is due on one date.</span>
                    </span>
                </label>
                <label class="due-mode-option">
                    <input type="radio" name="invoiceDueMode" ${splitOn ? 'checked' : ''} ${modeLocked ? 'disabled' : ''} onchange="if (this.checked) projectPage.togglePaymentPlan(true)">
                    <span>
                        <strong>Split payments</strong>
                        <span class="due-mode-hint">A deposit and later payments, each with its own due date.</span>
                    </span>
                </label>
            </div>`;

        if (hasPaid) {
            html += `<p class="crm-inline-note">Payments with money received stay as recorded. Raising the invoice total keeps those payments and adds any new balance as an additional payment due.</p>`;
        } else if (modeLocked) {
            html += `<p class="crm-inline-note">A payment is recorded on this invoice, so this cannot be changed. If you raise the total, the new balance is added as its own payment.</p>`;
        }

        if (plan.enabled || hasPaid) {
            this.rebalancePlanPercents();
            const amounts = this.planAmounts();
            const percentSum = plan.installments.reduce((sum, inst) => sum + (Number(inst.percent) || 0), 0);
            const sumOk = Math.abs(percentSum - 100) <= 0.01;

            html += plan.installments.map((inst, i) => (
                inst.status === 'paid' || inst.status === 'partial'
                    ? this.paidInstallmentHtml(inst, i)
                    : this.installmentRowHtml(inst, i, amounts[i])
            )).join('');
            html += `
                <div class="crm-actions-row" style="margin-top:10px">
                    <button type="button" class="crm-btn-sm" onclick="projectPage.addInstallment()">+ Add Payment</button>
                    ${hasPaid ? '' : '<button type="button" class="crm-btn-sm" onclick="projectPage.applyPreset5050()">Preset: 50% now / 50% at project start</button>'}
                    <span id="ppPercentNote" class="crm-inline-note" style="color:${sumOk ? 'var(--color-success)' : 'var(--color-danger)'}">
                        ${Math.round(percentSum * 100) / 100}% of 100% allocated
                    </span>
                </div>`;
        }
        box.innerHTML = html;
    }

    installmentRowHtml(inst, i, amount) {
        const offsetAbs = Math.abs(Number(inst.offsetDays) || 0);
        const direction = (Number(inst.offsetDays) || 0) >= 0 ? 'after' : 'before';
        const anchors = [
            ['project_start', 'project start'],
            ['project_end', 'project end'],
            ['contract_signed', 'contract signed'],
            ['issue_date', 'invoice issue date']
        ];
        return `
            <div class="pp-row" data-idx="${i}">
                <div class="pp-card-grid">
                    <label class="pp-field">Payment
                        <input type="text" class="pp-label" placeholder="Deposit" value="${CRM.escapeHtml(inst.label || '')}"
                            oninput="projectPage.updateInstallment(${i}, 'label', this.value)">
                    </label>
                    <label class="pp-field">Percent
                        <span class="pp-percent">
                            <input type="number" min="0" max="100" step="0.01" value="${inst.percent ?? ''}"
                                oninput="projectPage.updateInstallment(${i}, 'percent', this.value)">%
                        </span>
                    </label>
                    <label class="pp-field">Amount
                        <span class="pp-amount" id="ppAmount-${i}">${CRM.money(amount)}</span>
                    </label>
                    <button type="button" class="crm-btn-sm danger pp-remove" onclick="projectPage.removeInstallment(${i})" title="Remove payment">Remove</button>
                </div>
                <div class="pp-card-due">
                    <label class="pp-field">Due
                        <select onchange="projectPage.updateInstallment(${i}, 'dueType', this.value)">
                            <option value="immediate" ${inst.dueType === 'immediate' ? 'selected' : ''}>Immediately</option>
                            <option value="fixed" ${inst.dueType === 'fixed' ? 'selected' : ''}>On a date</option>
                            <option value="relative" ${inst.dueType === 'relative' ? 'selected' : ''}>Relative to a date</option>
                        </select>
                    </label>
                    ${inst.dueType === 'fixed' ? `
                        <label class="pp-field">Date
                            <input type="date" value="${CRM.escapeHtml(inst.dueDate || '')}"
                                onchange="projectPage.updateInstallment(${i}, 'dueDate', this.value)">
                        </label>` : ''}
                    ${inst.dueType === 'relative' ? `
                        <label class="pp-field">Days
                            <input type="number" min="0" step="1" value="${offsetAbs}"
                                oninput="projectPage.updateInstallment(${i}, 'offsetAbs', this.value)">
                        </label>
                        <label class="pp-field">When
                            <select onchange="projectPage.updateInstallment(${i}, 'direction', this.value)">
                                <option value="before" ${direction === 'before' ? 'selected' : ''}>Before</option>
                                <option value="after" ${direction === 'after' ? 'selected' : ''}>After</option>
                            </select>
                        </label>
                        <label class="pp-field">Anchor
                            <select onchange="projectPage.updateInstallment(${i}, 'anchor', this.value)">
                                ${anchors.map(([value, label]) => `<option value="${value}" ${inst.anchor === value ? 'selected' : ''}>${label}</option>`).join('')}
                            </select>
                        </label>` : ''}
                </div>
                ${this.reminderEditorHtml(inst.reminders, 'installment', i)}
            </div>`;
    }

    reminderList(raw) {
        if (!Array.isArray(raw)) return [{ kind: 'due', daysBefore: 0, daysAfter: 0 }];
        return raw.map((reminder) => {
            const kind = reminder?.kind === 'overdue' ? 'overdue' : 'due';
            const days = kind === 'overdue'
                ? Math.max(1, Math.min(365, Math.round(Number(reminder?.daysAfter ?? reminder?.daysBefore) || 1)))
                : Math.max(0, Math.min(365, Math.round(Number(reminder?.daysBefore) || 0)));
            return kind === 'overdue'
                ? { kind, daysBefore: 0, daysAfter: days }
                : { kind: 'due', daysBefore: days, daysAfter: 0 };
        });
    }

    reminderEditorHtml(raw, kind, index) {
        const reminders = this.reminderList(raw);
        const indexArg = index == null ? 'null' : index;
        const rows = reminders.map((reminder, reminderIndex) => {
            const overdue = reminder.kind === 'overdue';
            const days = overdue ? reminder.daysAfter : reminder.daysBefore;
            const overdueTip = 'Only sends if the invoice is still unpaid.';
            return `
            <span class="pp-reminder">
                <select aria-label="Reminder email type" onchange="projectPage.updateReminderKind('${kind}', ${indexArg}, ${reminderIndex}, this.value)">
                    <option value="due" ${overdue ? '' : 'selected'}>Payment due</option>
                    <option value="overdue" ${overdue ? 'selected' : ''}>Overdue</option>
                </select>
                <input type="number" min="${overdue ? 1 : 0}" max="365" step="1" value="${days}" aria-label="${overdue ? 'Days after the due date to email the client' : 'Days before the due date to email the client'}"
                    onchange="projectPage.updateReminder('${kind}', ${indexArg}, ${reminderIndex}, this.value)">
                <span>${overdue ? 'days after the due date' : 'days before the due date'}</span>
                ${overdue ? `<button type="button" class="pp-reminder-tip" title="${overdueTip}" aria-label="${overdueTip}">i</button>` : ''}
                <button type="button" class="crm-btn-sm" onclick="projectPage.removeReminder('${kind}', ${indexArg}, ${reminderIndex})">Remove email</button>
            </span>`;
        }).join('');
        return `<div class="pp-reminders">
            <div class="pp-reminders-head">
                <span class="pp-reminders-icon" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
                </span>
                <div class="pp-reminders-copy">
                    <span class="pp-reminders-title">Reminder emails</span>
                    <span class="pp-reminders-hint">Automatic messages to the client about this payment</span>
                </div>
            </div>
            ${rows}
            <span class="pp-reminder-actions">
                <button type="button" class="crm-btn-sm" onclick="projectPage.addReminder('${kind}', ${indexArg}, 'due')">Add payment due email</button>
                <button type="button" class="crm-btn-sm" title="Only sends if the invoice is still unpaid." onclick="projectPage.addReminder('${kind}', ${indexArg}, 'overdue')">Add overdue email</button>
            </span>
        </div>`;
    }

    reminderTarget(kind, index) {
        if (kind === 'invoice') {
        if (!Array.isArray(this.editingInvoice.reminders)) this.editingInvoice.reminders = [{ kind: 'due', daysBefore: 0, daysAfter: 0 }];
            return this.editingInvoice.reminders;
        }
        const inst = this.editingInvoice?.paymentPlan?.installments?.[index];
        if (!inst) return null;
        if (!Array.isArray(inst.reminders)) inst.reminders = [{ kind: 'due', daysBefore: 0, daysAfter: 0 }];
        return inst.reminders;
    }

    updateReminder(kind, index, reminderIndex, value) {
        const list = this.reminderTarget(kind, index);
        if (!list || !list[reminderIndex]) return;
        const overdue = list[reminderIndex].kind === 'overdue';
        const days = Math.max(overdue ? 1 : 0, Math.min(365, Math.round(Number(value) || 0)));
        if (overdue) list[reminderIndex].daysAfter = days;
        else list[reminderIndex].daysBefore = days;
    }

    updateReminderKind(kind, index, reminderIndex, value) {
        const list = this.reminderTarget(kind, index);
        if (!list || !list[reminderIndex]) return;
        const next = value === 'overdue' ? 'overdue' : 'due';
        list[reminderIndex].kind = next;
        if (next === 'overdue' && !(Number(list[reminderIndex].daysAfter) >= 1)) list[reminderIndex].daysAfter = 1;
        if (next === 'due' && list[reminderIndex].daysBefore == null) list[reminderIndex].daysBefore = 0;
        if (kind === 'invoice') this.renderInvoiceReminders();
        else this.renderPaymentPlan();
    }

    addReminder(kind, index, emailKind) {
        const list = this.reminderTarget(kind, index);
        if (!list) return;
        list.push(emailKind === 'overdue'
            ? { kind: 'overdue', daysBefore: 0, daysAfter: 1 }
            : { kind: 'due', daysBefore: 0, daysAfter: 0 });
        if (kind === 'invoice') this.renderInvoiceReminders();
        else this.renderPaymentPlan();
    }

    removeReminder(kind, index, reminderIndex) {
        const list = this.reminderTarget(kind, index);
        if (!list) return;
        list.splice(reminderIndex, 1);
        if (kind === 'invoice') this.renderInvoiceReminders();
        else this.renderPaymentPlan();
    }

    renderInvoiceReminders() {
        const block = document.getElementById('invoiceReminderBlock');
        if (!block) return;
        block.innerHTML = this.reminderEditorHtml(this.editingInvoice.reminders, 'invoice', null);
    }

    togglePaymentPlan(enabled) {
        const plan = this.editingInvoice.paymentPlan;
        if (this.planHasPaidInstallment()) {
            plan.enabled = true;
            this.renderPaymentPlan();
            return;
        }
        if (this.paidWithoutPlan()) {
            this.renderPaymentPlan();
            return;
        }
        plan.enabled = enabled;
        const fullDue = document.getElementById('invoiceFullDue');
        if (fullDue) fullDue.hidden = !!enabled;
        if (enabled && plan.installments.length === 0) {
            this.applyPreset5050();
            return;
        }
        this.renderPaymentPlan();
    }

    applyPreset5050() {
        if (this.planHasPaidInstallment()) return;
        this.editingInvoice.paymentPlan = {
            enabled: true,
            installments: [
                { label: 'Deposit', percent: 50, dueType: 'immediate', dueDate: null, anchor: 'project_start', offsetDays: 0, reminders: [{ daysBefore: 0 }] },
                { label: 'Final Payment', percent: 50, dueType: 'relative', dueDate: null, anchor: 'project_start', offsetDays: 0, reminders: [{ daysBefore: 0 }] }
            ]
        };
        this.renderPaymentPlan();
    }

    addInstallment() {
        this.editingInvoice.paymentPlan.installments.push({
            label: '', percent: 0, dueType: 'immediate', dueDate: null, anchor: 'project_start', offsetDays: 0, sourceIndex: null, reminders: [{ daysBefore: 0 }]
        });
        this.renderPaymentPlan();
    }

    removeInstallment(i) {
        const inst = this.editingInvoice.paymentPlan.installments[i];
        if (!inst || inst.status === 'paid' || inst.status === 'partial') return;
        this.editingInvoice.paymentPlan.installments.splice(i, 1);
        this.renderPaymentPlan();
    }

    updateInstallment(i, field, value) {
        const inst = this.editingInvoice.paymentPlan.installments[i];
        if (!inst || inst.status === 'paid' || inst.status === 'partial') return;
        if (field === 'percent') {
            inst.percent = Number(value) || 0;
            this.renderPaymentPlanAmounts();
            return;
        }
        if (field === 'offsetAbs') {
            const sign = (inst.offsetDays || 0) < 0 ? -1 : 1;
            inst.offsetDays = sign * Math.abs(Number(value) || 0);
            return;
        }
        if (field === 'direction') {
            inst.offsetDays = (value === 'before' ? -1 : 1) * Math.abs(inst.offsetDays || 0);
            return;
        }
        inst[field] = value;
        if (field === 'dueType') this.renderPaymentPlan();
    }

    /** Refresh the derived $ amounts and the percent-sum note without a full re-render. */
    renderPaymentPlanAmounts() {
        const plan = this.editingInvoice.paymentPlan;
        const amounts = this.planAmounts();
        plan.installments.forEach((inst, i) => {
            const cell = document.getElementById(`ppAmount-${i}`);
            if (cell) cell.textContent = CRM.money(amounts[i]);
        });
        const note = document.getElementById('ppPercentNote');
        if (note) {
            const percentSum = plan.installments.reduce((sum, inst) => sum + (Number(inst.percent) || 0), 0);
            const sumOk = Math.abs(percentSum - 100) <= 0.01;
            note.style.color = sumOk ? 'var(--color-success)' : 'var(--color-danger)';
            note.textContent = `${Math.round(percentSum * 100) / 100}% of 100% allocated`;
        }
    }

    renderInvoiceLines() {
        const tbody = document.getElementById('invoiceItemsBody');
        const items = this.editingInvoice.lineItems || [];
        tbody.innerHTML = items.map((item, i) => `
            <tr>
                <td><textarea class="inv-line-text" rows="1" data-line="${i}" data-field="day" placeholder="e.g., Fri, Nov 5" oninput="projectPage.updateInvoiceLine(this)">${CRM.escapeHtml(item.day || '')}</textarea></td>
                <td><textarea class="inv-line-text" rows="1" data-line="${i}" data-field="description" oninput="projectPage.updateInvoiceLine(this)">${CRM.escapeHtml(item.description || '')}</textarea></td>
                <td><textarea class="inv-line-text" rows="1" data-line="${i}" data-field="detail" oninput="projectPage.updateInvoiceLine(this)">${CRM.escapeHtml(item.detail || '')}</textarea></td>
                <td class="num"><input type="number" min="0" step="1" data-line="${i}" data-field="quantity" value="${item.quantity ?? 1}" oninput="projectPage.updateInvoiceLine(this)" style="text-align:right"></td>
                <td class="num"><input type="number" min="0" step="0.01" data-line="${i}" data-field="unitPrice" value="${item.unitPrice ?? 0}" oninput="projectPage.updateInvoiceLine(this)" style="text-align:right"></td>
                <td class="num" id="lineAmount-${i}">${CRM.money((item.quantity || 1) * (item.unitPrice || 0))}</td>
                <td><button class="crm-btn-sm danger" onclick="projectPage.removeInvoiceLine(${i})" title="Remove line">×</button></td>
            </tr>`).join('');
        tbody.querySelectorAll('textarea.inv-line-text').forEach((el) => this.autosizeInvoiceField(el));
        this.recalcInvoiceTotals();
    }

    autosizeInvoiceField(el) {
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.max(34, el.scrollHeight)}px`;
    }

    updateInvoiceLine(input) {
        const i = Number(input.dataset.line);
        const field = input.dataset.field;
        const item = this.editingInvoice.lineItems[i];
        if (!item) return;
        if (input.tagName === 'TEXTAREA') this.autosizeInvoiceField(input);
        if (field === 'quantity' || field === 'unitPrice') {
            item[field] = Number(input.value) || 0;
            const amountCell = document.getElementById(`lineAmount-${i}`);
            if (amountCell) amountCell.textContent = CRM.money((item.quantity || 0) * (item.unitPrice || 0));
            this.recalcInvoiceTotals();
        } else {
            item[field] = input.value;
        }
    }

    addInvoiceLine() {
        this.editingInvoice.lineItems.push({ day: '', description: '', detail: '', quantity: 1, unitPrice: 0, amount: 0 });
        this.renderInvoiceLines();
    }

    removeInvoiceLine(index) {
        this.editingInvoice.lineItems.splice(index, 1);
        this.renderInvoiceLines();
    }

    recalcInvoiceTotals() {
        const items = this.editingInvoice?.lineItems || [];
        const subtotal = items.reduce((sum, item) => sum + (item.quantity || 0) * (item.unitPrice || 0), 0);
        const discount = Number(document.getElementById('invDiscount')?.value) || 0;
        document.getElementById('invSubtotalDisplay').textContent = CRM.money(subtotal);
        document.getElementById('invTotalDisplay').textContent = CRM.money(Math.max(0, subtotal - discount));
        const summary = document.getElementById('invoicePaymentSummary');
        if (summary) {
            const wrap = document.createElement('div');
            wrap.innerHTML = this.invoicePaymentSummaryHtml(this.editingInvoice);
            const next = wrap.firstElementChild;
            if (next) summary.replaceWith(next);
            else summary.remove();
        } else if ((Number(this.editingInvoice?.amountPaid) || 0) > 0.009) {
            const totals = document.querySelector('#invoiceEditorCard .invoice-totals');
            if (totals) totals.insertAdjacentHTML('afterend', this.invoicePaymentSummaryHtml(this.editingInvoice));
        }
        if (this.editingInvoice?.paymentPlan?.enabled || this.planHasPaidInstallment()) {
            // A new total shifts the percents when payments are locked, so the rows are redrawn.
            if (this.rebalancePlanPercents()) this.renderPaymentPlan();
            else this.renderPaymentPlanAmounts();
        }
    }

    collectInvoiceBody() {
        const party = (prefix) => ({
            name: document.getElementById(`${prefix}Name`).value,
            company: document.getElementById(`${prefix}Company`).value,
            email: document.getElementById(`${prefix}Email`).value,
            phone: document.getElementById(`${prefix}Phone`).value,
            address: document.getElementById(`${prefix}Address`).value
        });
        const body = {
            subtitle: document.getElementById('invSubtitle').value,
            headerNote: document.getElementById('invHeaderNote').value,
            footerNote: document.getElementById('invFooterNote').value,
            issueDate: document.getElementById('invIssueDate').value || null,
            dueDate: document.getElementById('invDueDate').value || null,
            reminders: Array.isArray(this.editingInvoice.reminders) ? this.editingInvoice.reminders : [{ daysBefore: 0 }],
            from: party('invFrom'),
            to: party('invTo'),
            lineItems: this.editingInvoice.lineItems,
            discountAmount: Number(document.getElementById('invDiscount').value) || 0
        };
        const plan = this.editingInvoice.paymentPlan || { enabled: false, installments: [] };
        body.paymentPlan = {
            enabled: !!plan.enabled,
            installments: (plan.installments || []).map((inst) => {
                const row = {
                    label: inst.label || '',
                    percent: inst.percent,
                    dueType: inst.dueType,
                    dueDate: inst.dueDate || null,
                    anchor: inst.anchor,
                    offsetDays: inst.offsetDays || 0,
                    reminders: Array.isArray(inst.reminders) ? inst.reminders : [{ daysBefore: 0 }]
                };
                if (Number.isInteger(inst.sourceIndex)) row.sourceIndex = inst.sourceIndex;
                return row;
            })
        };
        return body;
    }

    async saveInvoice({ silent = false } = {}) {
        try {
            this.editingInvoice = await CRM.api(`/api/invoices/${this.editingInvoice._id}`, {
                method: 'PUT',
                body: this.collectInvoiceBody()
            });
            if (!silent) showAlertModal('Invoice saved.', 'success', null, true);
            await this.load();
            this.renderInvoices();
            document.getElementById('invoicesTabBadge').textContent = this.data.invoices.length;
            if (document.getElementById('invoiceEditorCard')) this.renderInvoiceEditor();
        } catch (error) {
            showAlertModal(error.message, 'error');
            throw error;
        }
    }

    async emailInvoice() {
        if (!this.editingInvoice) return;
        const defaultEmail = this.editingInvoice.to?.email
            || this.data.project?.client?.email
            || '';
        const values = await showPromptModal({
            title: 'Send Invoice',
            message: 'Email the invoice link to your client.',
            confirmText: 'Send Email',
            fields: [{
                name: 'email',
                label: 'Recipient email',
                type: 'email',
                value: defaultEmail,
                required: true
            }]
        });
        if (!values?.email) return;
        try {
            await this.saveInvoice({ silent: true });
            const result = await CRM.api(`/api/invoices/${this.editingInvoice._id}/email`, {
                method: 'POST',
                body: { email: values.email }
            });
            this.editingInvoice = result.invoice;
            await this.load();
            this.renderInvoices();
            this.renderInvoiceEditor();
            showAlertModal(
                `Invoice emailed to <strong>${CRM.escapeHtml((result.emailedTo || [values.email]).join(', '))}</strong>.`,
                'success', 'Invoice Sent', false, true
            );
        } catch (error) {
            if (error.message) showAlertModal(error.message, 'error');
        }
    }

    async sendInvoice() {
        try {
            await this.saveInvoice({ silent: true });
            const result = await CRM.api(`/api/invoices/${this.editingInvoice._id}/send`, { method: 'POST' });
            this.editingInvoice = result.invoice;
            await this.load();
            this.renderInvoices();
            this.renderInvoiceEditor();
            const copied = await CRM.copyToClipboard(result.link);
            showAlertModal(
                `Invoice link ready${copied ? ' (copied to clipboard)' : ''}:<br><code>${CRM.escapeHtml(result.link)}</code><br><br>This is the formal invoice your client can view and pay online.`,
                'success', 'Shareable Link Ready', false, true
            );
        } catch (error) {
            if (error.message) showAlertModal(error.message, 'error');
        }
    }

    invoiceForPayment(invoiceId) {
        if (this.editingInvoice && String(this.editingInvoice._id) === String(invoiceId)) {
            return this.editingInvoice;
        }
        return (this.data?.invoices || []).find((inv) => String(inv._id) === String(invoiceId)) || null;
    }

    async markInvoicePaid(invoiceId) {
        const inv = this.invoiceForPayment(invoiceId);
        const remaining = Math.max(0, (Number(inv?.total) || 0) - (Number(inv?.amountPaid) || 0));
        const hasPlan = !!(inv?.paymentPlan?.enabled && (inv.paymentPlan.installments || []).length);
        const payment = await this.promptManualPayment(
            'Mark Invoice Paid',
            hasPlan
                ? 'All unpaid installments will be marked paid.'
                : 'The full balance will be marked paid.',
            CRM.money(remaining)
        );
        if (!payment) return;
        try {
            await CRM.api(`/api/invoices/${invoiceId}/mark-paid`, {
                method: 'POST',
                body: {
                    paidDate: payment.paidDate,
                    paymentMethod: payment.paymentMethod,
                    paymentNote: payment.paymentNote
                }
            });
            showAlertModal('Invoice marked as paid.', 'success', null, true);
            await this.reload();
            this.showTab('invoices');
            if (this.editingInvoice && String(this.editingInvoice._id) === String(invoiceId)) {
                await this.editInvoice(invoiceId);
            }
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async markInstallmentPaid(invoiceId, index) {
        const inv = this.invoiceForPayment(invoiceId);
        const inst = inv?.paymentPlan?.installments?.[index];
        const scheduled = Number(inst?.amount) || 0;
        const remaining = this.installmentRemaining(inst || { amount: 0 });
        const label = inst?.label || 'this payment';
        const payment = await this.promptManualPayment(
            'Record payment',
            `${label} is ${CRM.money(scheduled)}. ${CRM.money(remaining)} is still due. You can record less than that.`,
            { amount: remaining, editable: true }
        );
        if (!payment) return;
        try {
            const updated = await CRM.api(`/api/invoices/${invoiceId}/mark-installment-paid`, {
                method: 'POST',
                body: {
                    index,
                    amount: payment.amount,
                    paidDate: payment.paidDate,
                    paymentMethod: payment.paymentMethod,
                    paymentNote: payment.paymentNote
                }
            });
            const updatedInst = updated?.invoice?.paymentPlan?.installments?.[index];
            const left = this.installmentRemaining(updatedInst || {});
            const message = updatedInst?.status === 'paid'
                ? 'Payment recorded. This installment is paid in full.'
                : `Payment recorded. ${CRM.money(left)} is still due on this installment.`;
            showAlertModal(message, 'success', null, true);
            await this.reload();
            this.showTab('invoices');
            await this.editInvoice(invoiceId);
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    /** Undo a payment recorded by mistake, refunded, or lost to a dispute. installmentIndex is null on a one-payment invoice. */
    async removePayment(invoiceId, installmentIndex, paymentIndex) {
        const inv = this.invoiceForPayment(invoiceId);
        if (!inv) return;
        const hasPlan = !!(inv.paymentPlan?.enabled && (inv.paymentPlan.installments || []).length);
        const inst = hasPlan ? inv.paymentPlan.installments[installmentIndex] : null;
        const payment = hasPlan
            ? this.installmentPayments(inst)[paymentIndex]
            : { amount: inv.amountPaid, paidAt: inv.paidAt, paymentMethod: inv.paymentMethod };
        if (!payment || !(Number(payment.amount) > 0)) return;
        const viaStripe = hasPlan ? this.paymentViaStripe(payment, inst, inv) : !!inv.stripePaymentIntentId;
        const how = viaStripe ? 'Stripe' : (CRM.paymentMethodLabel(payment.paymentMethod) || 'recorded');
        const target = hasPlan ? ` for ${inst.label || `Payment ${installmentIndex + 1}`}` : '';
        const message = `${CRM.money(payment.amount)} (${how}${this.paidOnLabel(payment.paidAt)})${target} will be taken off this invoice, and that amount goes back to unpaid. `
            + (viaStripe ? 'This does not refund the client. Refund the charge in Stripe separately if needed. ' : '')
            + 'The client is not emailed, and a receipt already sent is not recalled.';
        const values = await showPromptModal({
            title: 'Remove payment',
            message,
            confirmText: 'Remove payment',
            fields: [{
                name: 'reason',
                label: 'Reason (kept with the invoice)',
                type: 'textarea',
                required: false,
                maxLength: 500,
                placeholder: 'Recorded by mistake, wrong amount, refunded'
            }]
        });
        if (!values) return;
        try {
            await CRM.api(`/api/invoices/${invoiceId}/remove-payment`, {
                method: 'POST',
                body: {
                    installmentIndex,
                    paymentIndex,
                    amount: payment.amount,
                    reason: values.reason || ''
                }
            });
            showAlertModal('Payment removed. The invoice shows that amount as unpaid again.', 'success', null, true);
            await this.reload();
            this.showTab('invoices');
            await this.editInvoice(invoiceId);
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }

    async voidOrDeleteInvoice(invoiceId, status) {
        const isDraft = status === 'draft';
        const confirmed = await showConfirmModal(
            isDraft ? 'Delete this draft invoice?' : 'Void this invoice? The shareable link will stop working.',
            isDraft ? 'Delete Invoice' : 'Void Invoice',
            isDraft ? 'Delete' : 'Void'
        );
        if (!confirmed) return;
        try {
            if (isDraft) {
                await CRM.api(`/api/invoices/${invoiceId}`, { method: 'DELETE' });
            } else {
                await CRM.api(`/api/invoices/${invoiceId}/void`, { method: 'POST' });
            }
            if (this.editingInvoice && this.editingInvoice._id === invoiceId) {
                this.closeInvoiceEditor();
            }
            await this.reload();
            this.showTab('invoices');
        } catch (error) {
            showAlertModal(error.message, 'error');
        }
    }
}

const projectPage = new ProjectPage();
window.projectPage = projectPage;
