"""Tk operator window. Transaction decisions remain in DispenseWorkflow/services."""

import sqlite3
import tkinter as tk
from collections import Counter
from tkinter import messagebox, ttk

from .workflow import DispenseWorkflow


SEVERITY_COLOURS = {
    None: ('#e6f4ea', '#185b2b'),
    'warning': ('#fff3cd', '#664d03'),
    'error': ('#fde7e9', '#9b1c20'),
    'critical': ('#8b0000', '#ffffff'),
}

ROLE_LABELS = {
    'NURSE': 'Nurse', 'CHARGE_NURSE': 'Charge nurse',
    'PHARMACIST': 'Pharmacist', 'PHARMACY_TECHNICIAN': 'Pharmacy technician',
    'MAINTENANCE_TECHNICIAN': 'Maintenance technician',
}


class DispensingWindow:
    def __init__(self, root, workflow, delivery=None, hms_status=None):
        self.root, self.workflow, self.delivery = root, workflow, delivery
        self.hms_status = hms_status if hms_status is not None else {}
        root.title('ADC | Operator sign-in')
        root.geometry('960x660')
        root.minsize(920, 640)
        root.configure(bg='#edf2f7')
        style = ttk.Style(root)
        style.theme_use('clam')
        body_font = ('Segoe UI', 11)
        bold_font = ('Segoe UI', 11, 'bold')
        style.configure('.', font=body_font, foreground='#102438', background='#edf2f7')
        style.configure('TLabel', padding=0)
        style.configure('TButton', padding=(10, 4))
        style.configure('TLabelframe.Label', font=('Segoe UI', 12, 'bold'))
        style.configure('TEntry', fieldbackground='white', foreground='#102438')
        style.configure('TCombobox', fieldbackground='white', foreground='#102438')

        body = ttk.Frame(root, padding=6)
        body.pack(fill='both', expand=True)
        body.columnconfigure(0, weight=1)
        heading = ttk.Frame(body)
        heading.grid(row=0, sticky='ew')
        self.heading = tk.StringVar(value='Operator sign-in')
        ttk.Label(heading, textvariable=self.heading, font=('Segoe UI', 17, 'bold')).pack(side='left')
        ttk.Label(heading, text='SIMULATED HARDWARE  •  Synthetic staff IDs and medication stock').pack(
            side='right')
        self.status = tk.StringVar()
        self.connection = tk.StringVar()
        status_panel = ttk.Frame(body)
        status_panel.grid(row=2, sticky='ew', pady=1)
        status_line = ttk.Frame(status_panel)
        status_line.pack(fill='x')
        ttk.Label(status_line, textvariable=self.status, font=bold_font).pack(side='left')
        ttk.Label(status_line, textvariable=self.connection).pack(side='right')
        self.alarm = tk.StringVar()
        self.alarm_label = tk.Label(status_panel, textvariable=self.alarm,
                                    font=bold_font, anchor='w', pady=0,
                                    justify='left', wraplength=880)
        self.alarm_label.pack(fill='x')
        self.fault_status = tk.StringVar()
        self.fault_label = tk.Label(status_panel, textvariable=self.fault_status,
                                    font=body_font, anchor='w', pady=0,
                                    justify='left', wraplength=880)
        self.fault_label.pack(fill='x')

        selection = self._panel(body, 'Cabinet and operator', 3)
        self.cabinet = tk.StringVar(value=workflow.cabinet_id)
        self.cabinet_selector = ttk.Combobox(selection, textvariable=self.cabinet,
                                           values=workflow.cabinet_options(), state='readonly',
                                           width=12, font=body_font)
        self.cabinet_selector.grid(row=0, column=0, sticky='ew', padx=4, pady=2)
        self.cabinet_selector.bind('<<ComboboxSelected>>', self._select_cabinet)
        self.medication = tk.StringVar()
        self.selector = ttk.Combobox(selection, textvariable=self.medication,
                                     state='readonly', width=24, font=body_font)
        self.selector.grid(row=0, column=1, sticky='ew', padx=4, pady=2)
        self.selector.bind('<<ComboboxSelected>>', self._select)
        self._sync_selection()
        self.badge = tk.StringVar()
        self.badge_entry = ttk.Entry(selection, textvariable=self.badge, width=22, font=body_font)
        self.badge_entry.grid(row=1, column=0, columnspan=2, sticky='ew', padx=4)
        self.badge_entry.bind('<Return>', lambda event: self._login())
        self.login_button = self._button(selection, 'Sign in', self._login, 1, 2)
        self.logout_button = self._button(selection, 'Sign out', self._logout, 1, 3)
        ttk.Label(selection, text='Enter your badge. Changing ADC signs you out.').grid(
            row=0, column=2, columnspan=2, sticky='w', padx=4)

        self.tabs = ttk.Notebook(body)
        self.tabs.grid(row=4, sticky='ew', pady=2)
        self.operations_page = ttk.Frame(self.tabs)
        self.inventory_page = ttk.Frame(self.tabs)
        self.maintenance_page = ttk.Frame(self.tabs)
        for page in (self.operations_page, self.inventory_page, self.maintenance_page):
            page.columnconfigure(0, weight=1)
        self._view_permissions = None

        request = self._panel(self.operations_page, 'Request access', 0)
        self.operation = tk.StringVar(value='DISPENSE')
        self.operation_selector = ttk.Combobox(request, textvariable=self.operation,
                                              values=('DISPENSE',), state='readonly', width=14)
        self.operation_selector.grid(row=0, column=0, sticky='ew', padx=4)
        self.operation_selector.bind('<<ComboboxSelected>>', self._operation_changed)
        self.stock = tk.StringVar()
        ttk.Label(request, textvariable=self.stock, wraplength=680).grid(
            row=0, column=1, columnspan=3, sticky='w', padx=4)
        ttk.Label(request, text='Units requested').grid(row=1, column=0, sticky='w', padx=4)
        self.quantity = tk.StringVar(value='1')
        self.quantity_entry = ttk.Entry(request, textvariable=self.quantity, width=8, font=body_font)
        self.quantity_entry.grid(row=1, column=1, sticky='ew', padx=4)
        self.begin_button = self._button(request, 'Request / unlock', self._begin, 1, 2)

        drawer = self._panel(self.operations_page, 'Simulated drawer and confirmation', 1)
        self.drawer_status = tk.StringVar()
        self.open_button = self._button(drawer, 'Open drawer', self._open, 1, 0)
        self.actual_label = ttk.Label(drawer, text='Units actually removed')
        self.actual_label.grid(row=2, column=0, sticky='w', padx=4)
        self.actual = tk.StringVar()
        self.actual_entry = ttk.Entry(drawer, textvariable=self.actual, width=8, font=body_font)
        self.actual_entry.grid(row=2, column=1, sticky='ew', padx=4)
        ttk.Label(drawer, text='A sensor would verify this count on a physical cabinet.',
                  wraplength=260).grid(row=2, column=2, sticky='w', padx=4)
        self.confirm_button = self._button(drawer, 'Confirm removal', self._confirm, 2, 3)
        ttk.Label(drawer, text='Open, transfer units, close / lock, then confirm the actual quantity.',
                  wraplength=460).grid(row=1, column=1, columnspan=3, sticky='w', padx=4)

        result = self._panel(self.operations_page, 'Result', 2)
        self.receipt = tk.StringVar(value='No completed dispense in this session.')
        ttk.Label(result, textvariable=self.receipt, wraplength=870, justify='left').grid(sticky='w', padx=4)
        self._build_inventory()
        self._build_maintenance()

        safety = self._panel(body, 'Drawer status', 5)
        ttk.Label(safety, textvariable=self.drawer_status, wraplength=550).grid(
            row=0, column=0, columnspan=2, sticky='w', padx=4)
        self.close_button = self._button(safety, 'Close / lock', self._close, 0, 2)
        self.cancel_button = self._button(safety, 'Cancel request', self._cancel, 0, 3)
        self.message = tk.StringVar(value='Select an ADC and medication, enter a synthetic badge ID, then sign in.')
        self.message_label = tk.Label(body, textvariable=self.message, bg='#edf2f7', fg='#102438',
                                     font=bold_font, wraplength=880, justify='left', anchor='w', pady=0)
        self.message_label.grid(row=6, sticky='ew', pady=1)
        root.protocol('WM_DELETE_WINDOW', self._quit)
        self.badge_entry.focus_set()
        self._tick()

    def _build_inventory(self):
        self.inventory_table = ttk.Treeview(self.inventory_page, columns=('name', 'count', 'minimum'),
                                            show='headings', height=3, selectmode='none')
        for column, label in (('name', 'Medication'), ('count', 'Recorded units'), ('minimum', 'Minimum stock')):
            self.inventory_table.heading(column, text=label)
            self.inventory_table.column(column, width=200)
        self.inventory_table.grid(row=0, sticky='ew', padx=4, pady=4)
        self._inventory_rows = None
        panel = self._panel(self.inventory_page, 'Reconcile selected medication', 1)
        ttk.Label(panel, text='Unresolved transaction').grid(row=0, column=0, sticky='w', padx=4)
        self.reconciliation_id = tk.StringVar()
        self.reconciliation_selector = ttk.Combobox(panel, textvariable=self.reconciliation_id,
                                                   state='readonly', width=40)
        self.reconciliation_selector.grid(row=0, column=1, columnspan=3, sticky='ew', padx=4)
        ttk.Label(panel, text='Actual total stock').grid(row=1, column=0, sticky='w', padx=4)
        self.reconciliation_count = tk.StringVar()
        self.reconciliation_entry = ttk.Entry(panel, textvariable=self.reconciliation_count)
        self.reconciliation_entry.grid(row=1, column=1, sticky='ew', padx=4)
        ttk.Label(panel, text='Reason').grid(row=2, column=0, sticky='w', padx=4)
        self.reconciliation_reason = tk.StringVar()
        self._reconciliation_context = None
        self.reason_entry = ttk.Entry(panel, textvariable=self.reconciliation_reason)
        self.reason_entry.grid(row=2, column=1, columnspan=3, sticky='ew', padx=4)
        self.reconcile_button = self._button(panel, 'Save verified count', self._reconcile, 1, 3)
        ttk.Label(self.inventory_page,
                  text='Select a medication above. Reconciliation requires a closed, locked drawer.\n'
                       'Maintenance recovery and a passing self-test are required to resume operation.',
                  wraplength=880).grid(row=2, sticky='w', padx=4, pady=4)

    def _build_maintenance(self):
        panel = self._panel(self.maintenance_page, 'Maintenance and diagnostics', 0)
        self.diagnostics = tk.StringVar()
        ttk.Label(panel, textvariable=self.diagnostics, wraplength=860, justify='left').grid(
            row=0, column=0, columnspan=4, sticky='w', padx=4, pady=6)
        self.maintenance_button = self._button(panel, 'Enter maintenance', self._enter_maintenance, 1, 0)
        self.recover_button = self._button(panel, 'Complete / run self-test', self._recover, 1, 2)
        ttk.Label(panel, text='Close and lock the drawer before entering maintenance.\n'
                             'Repair hardware failures and reconcile unresolved stock before recovery.',
                  wraplength=860).grid(row=2, column=0, columnspan=4, sticky='w', padx=4, pady=6)

    @staticmethod
    def _panel(body, title, row):
        panel = ttk.LabelFrame(body, text=title, padding=2)
        panel.grid(row=row, sticky='ew', pady=1)
        for column in range(4):
            panel.columnconfigure(column, weight=1)
        return panel

    @staticmethod
    def _button(parent, text, action, row, column):
        button = ttk.Button(parent, text=text, command=action)
        parent.rowconfigure(row, minsize=36)
        button.grid(row=row, column=column, sticky='nsew', padx=4)
        return button

    def _message(self, text, error=False):
        self.message.set(('Error: ' if error else '') + text)
        self.message_label.configure(fg='#9b1c20' if error else '#102438')

    def _action(self, action, message):
        try:
            action()
        except (ValueError, PermissionError, RuntimeError, sqlite3.Error, OSError) as exc:
            self._message(str(exc), error=True)
        else:
            self._message(message)
        self._refresh()

    def _sync_selection(self):
        self.cabinet.set(self.workflow.cabinet_id)
        options = self.workflow.medication_options()
        counts = Counter(name for _, name in options)
        self.choices = {name if counts[name] == 1 else f'{name} ({key})': key for key, name in options}
        self.selector.configure(values=list(self.choices))
        selected = self.workflow.service.inventory.medication_id
        self.medication.set(next((name for name, key in self.choices.items() if key == selected), ''))

    def _select_cabinet(self, event=None):
        self._action(lambda: self.workflow.select(self.cabinet.get()),
                     'Cabinet selected. Sign in to operate this ADC.')
        self.quantity.set('1')
        self.actual.set('')
        self.badge.set('')

    def _select(self, event=None):
        self._action(lambda: self.workflow.select_medication(self.choices[self.medication.get()]),
                     'Medication selected.')
        self.quantity.set('1')
        self.actual.set('')

    def _login(self):
        self._action(lambda: self.workflow.login(self.badge.get()), 'Signed in. Your permitted actions are available.')
        self.badge.set('')

    def _logout(self):
        self._action(self.workflow.logout, 'Signed out.')
        self.actual.set('')

    def _begin(self):
        self.actual.set('')
        self._action(lambda: self.workflow.begin(self.quantity.get(), operation=self.operation.get()),
                     'Access requested. Check drawer feedback, then open the simulated drawer.')

    def _open(self):
        self._action(self.workflow.open_drawer, 'Drawer open. Transfer the requested units, then close the drawer.')

    def _close(self):
        self._action(self.workflow.close_drawer, 'Drawer closed. Enter the actual units transferred, then confirm.')

    def _confirm(self):
        self._action(lambda: self.workflow.confirm(self.actual.get()), 'Stock movement completed and saved locally.')

    def _operation_changed(self, event=None):
        request = self.workflow.request
        if request and request['status'] == 'ACTIVE':
            self.operation.set(request['operation'])
        self.actual.set('')
        self._refresh()

    def _reconcile(self):
        self._action(lambda: self.workflow.reconcile(self.reconciliation_id.get(),
                     self.reconciliation_count.get(), self.reconciliation_reason.get()),
                     'Verified stock saved. A maintenance technician must complete recovery.')

    def _enter_maintenance(self):
        self._action(self.workflow.enter_maintenance, 'Maintenance mode entered.')

    def _recover(self):
        self._action(self.workflow.recover, 'Recovery completed. Cabinet self-test passed.')

    def _refresh_role(self, data):
        permissions = data['permissions']
        role = ROLE_LABELS.get(data['role'], 'Access revoked' if data['user_id'] else 'Operator sign-in')
        self.heading.set(role)
        self.root.title('ADC | ' + role)
        if permissions == self._view_permissions:
            return
        self._view_permissions = permissions
        for tab in self.tabs.tabs():
            self.tabs.forget(tab)
        operations = tuple(op for op in ('DISPENSE', 'RESTOCK') if op in permissions)
        self.operation_selector.configure(values=operations)
        if self.operation.get() not in operations:
            self.operation.set(operations[0] if operations else '')
        if operations:
            title = 'Dispense / Restock' if len(operations) == 2 else (
                'Dispense medication' if operations[0] == 'DISPENSE' else 'Restock medication')
            self.tabs.add(self.operations_page, text=title)
        if 'RESTOCK' in permissions:
            self.tabs.add(self.inventory_page, text='Inventory & reconciliation')
        if 'MAINTENANCE' in permissions:
            self.tabs.add(self.maintenance_page, text='Maintenance & diagnostics')
        if self.tabs.tabs():
            self.tabs.grid()
            self.tabs.select(self.tabs.tabs()[0])
        else:
            self.tabs.grid_remove()

    def _refresh_inventory(self, data):
        rows = tuple((r.medication_id, r.medication_name, r.quantity, r.par_min) for r in data['inventory'])
        if rows != self._inventory_rows:
            for item in self.inventory_table.get_children():
                self.inventory_table.delete(item)
            for key, name, count, minimum in rows:
                self.inventory_table.insert('', 'end', values=(f'{name} ({key})', count, minimum))
            self._inventory_rows = rows
        unresolved = tuple(r['transaction_id'] for r in data['unresolved_requests']
                           if r['medication_id'] == data['medication_id'])
        self.reconciliation_selector.configure(values=unresolved)
        if self.reconciliation_id.get() not in unresolved:
            self.reconciliation_id.set(unresolved[0] if unresolved else '')
        context = (data['cabinet_id'], data['medication_id'], data['user_id'], self.reconciliation_id.get())
        if context != self._reconciliation_context:
            self.reconciliation_count.set('')
            self.reconciliation_reason.set('')
            self._reconciliation_context = context
        enabled = 'RESTOCK' in data['permissions'] and bool(unresolved) and not (
            data['request'] and data['request'].status == 'ACTIVE')
        self._enable(self.reconcile_button, enabled)
        self._enable(self.reconciliation_entry, enabled)
        self._enable(self.reason_entry, enabled)

    def _cancel(self):
        if messagebox.askyesno('Cancel request',
                              'Access may already have been possible. Cancelling leaves the stock outcome '
                              'unresolved and blocks this cabinet until reconciliation. Continue?', parent=self.root):
            self._action(self.workflow.cancel, 'Request stopped. Close any open drawer; reconciliation is required.')

    @staticmethod
    def _enable(widget, enabled):
        widget.configure(state='normal' if enabled else 'disabled')

    def _refresh(self):
        try:
            data = self.workflow.snapshot()
        except (sqlite3.Error, OSError, ValueError) as exc:
            self._refresh_alerts(unavailable=True)
            self.status.set('FAULT | Records unavailable')
            self._message(str(exc), error=True)
            for widget in (self.begin_button, self.open_button, self.confirm_button, self.login_button,
                           self.reconcile_button, self.maintenance_button, self.recover_button):
                self._enable(widget, False)
            return
        self._refresh_alerts()
        self._sync_selection()
        self._refresh_role(data)
        self._refresh_inventory(data)
        request = data['request']
        active = request is not None and request.status == 'ACTIVE'
        signed_in = data['user_id'] is not None
        normal = data['mode'] == 'NORMAL'
        if active:
            self.operation.set(request.operation)
        elif self.operation.get() not in self.operation_selector['values']:
            choices = self.operation_selector['values']
            self.operation.set(choices[0] if choices else '')
        operation = self.operation.get()
        permitted = operation in data['permissions']
        can_request = permitted and normal and not active and not data['unresolved'] and data['medication_id'] is not None
        can_handle = (permitted and normal and active and data['medication_id'] in self.choices.values()
                      and (operation == 'RESTOCK' or request.requested_quantity <= data['limit']))
        opened, locked = data['drawer']['open'], data['drawer']['locked']
        actor = data['user_id'] or 'Signed out'
        role = ROLE_LABELS.get(data['role'], 'Access revoked' if signed_in else '')
        self.status.set(f"{data['cabinet_id']}  |  {data['mode']}  |  {actor}  {role}")
        stock = (f"{data['medication']}  |  Recorded stock: {data['stock']} units  |  Dispense limit: {data['limit']} units"
                 if data['medication_id'] else 'No medications configured for this cabinet')
        if data['par_min'] is not None and data['stock'] <= data['par_min']:
            stock += f"  |  Low stock (minimum {data['par_min']})"
        self.stock.set(stock)
        restocking = operation == 'RESTOCK'
        self.actual_label.configure(text='Units actually added' if restocking else 'Units actually removed')
        self.confirm_button.configure(text='Confirm addition' if restocking else 'Confirm removal')
        position = 'UNKNOWN' if opened is None else ('OPEN' if opened else 'CLOSED')
        lock = 'UNKNOWN' if locked is None else ('LOCKED' if locked else 'UNLOCKED')
        progress = f"{request.status} — requested {request.requested_quantity} units" if request else 'No current request'
        self.drawer_status.set(f'{position} / {lock}  |  {progress}')
        self.selector.configure(state='disabled' if active else 'readonly')
        self.cabinet_selector.configure(state='disabled' if active else 'readonly')
        self.operation_selector.configure(state='readonly' if permitted and not active else 'disabled')
        self._enable(self.badge_entry, not signed_in)
        self._enable(self.login_button, not signed_in)
        self._enable(self.logout_button, signed_in and not active)
        self._enable(self.quantity_entry, can_request)
        self._enable(self.begin_button, can_request)
        self._enable(self.cancel_button, active)
        self._enable(self.open_button, can_handle and opened is False and locked is False)
        self._enable(self.close_button, opened is not False)
        self._enable(self.actual_entry, can_handle)
        self._enable(self.confirm_button, can_handle and opened is False and locked is True)
        maintenance = 'MAINTENANCE' in data['permissions'] and not active
        self._enable(self.maintenance_button, maintenance and data['mode'] in ('NORMAL', 'FAULT'))
        self._enable(self.recover_button, maintenance and data['mode'] in ('FAULT', 'MAINTENANCE'))
        self.diagnostics.set(f"Mode: {data['mode']}\nDrawer: {position} / {lock}\n"
                             f"Active faults: {', '.join(data['faults']) or 'None'}\n"
                             f"Unresolved stock transactions: {len(data['unresolved_requests'])}")
        result = data['result']
        if result:
            movement = 'added' if result.operation == 'RESTOCK' else 'removed'
            self.receipt.set(f'COMPLETED: {result.quantity} units of {data["medication"]} {movement}. '
                             f'Stock: {result.quantity_before} → {result.quantity_after}\n'
                             f'Operator: {result.user_id}  |  Transaction: {result.transaction_id}')
        elif data['unresolved']:
            self.receipt.set('UNRESOLVED: stock has not been updated. Close the drawer; authorized reconciliation is required.')
        else:
            self.receipt.set('Stock updates only after drawer access, closure/locking and matching quantity confirmation.')
        fault_state = (data['cabinet_id'], data['faults'])
        if data['faults'] and fault_state != getattr(self, '_last_faults', None):
            self._message('Cabinet blocked: ' + ', '.join(data['faults']) + '. Close any open drawer.', error=True)
        self._last_faults = fault_state
        status = self.hms_status.get(data['cabinet_id'])
        self.connection.set(status or ('Event delivery: online' if self.delivery and self.delivery.online
                                       else 'Event delivery: offline — records retained locally'))

    def _refresh_alerts(self, unavailable=False):
        alerts = self.workflow.alert_snapshot()
        severity = alerts['severity']
        if alerts['alarms']:
            cabinets = ', '.join(sorted({f['cabinet_id'] for f in alerts['alarms']}))
            text = f"ALARM ACTIVE | {severity.upper()} | {len(alerts['alarms'])} active fault(s) | {cabinets}"
        else:
            text = 'ALARM CLEAR | No active cabinet faults'
        if unavailable:
            text = 'ALARM STATUS UNAVAILABLE | Check cabinet and records' + (
                f' | Known severity: {severity.upper()}' if severity else '')
            severity = 'critical' if severity == 'critical' else 'error'
        self.alarm.set(text)
        bg, fg = SEVERITY_COLOURS[severity]
        self.alarm_label.configure(bg=bg, fg=fg)
        self.fault_status.set('Selected cabinet faults: ' + (
            '; '.join(f"{f['type']} [{f['severity'].upper()}]" for f in alerts['faults'])
            or ('Unavailable' if unavailable else 'None')))
        selected_severity = alerts['selected_severity']
        if unavailable and selected_severity != 'critical':
            selected_severity = 'error'
        bg, fg = SEVERITY_COLOURS[selected_severity]
        self.fault_label.configure(bg=bg, fg=fg)

    def _tick(self):
        try:
            self.workflow.poll()
            self._refresh()
        except (ValueError, RuntimeError, sqlite3.Error, OSError) as exc:
            self._refresh_alerts(unavailable=True)
            self._message(str(exc), error=True)
        self.root.after(100, self._tick)

    def _quit(self):
        try:
            if self.workflow.active and not messagebox.askyesno(
                'Leave active request?', 'Closing now leaves this request unresolved. Stock will not be '
                'updated, and reconciliation will be required. Close anyway?', parent=self.root):
                return
            self.workflow.shutdown()
        except (ValueError, RuntimeError, sqlite3.Error, OSError) as exc:
            self._message(str(exc), error=True)
            if not messagebox.askyesno('Records unavailable',
                                      'Unable to finish shutdown records. The request must be checked before reuse. '
                                      'Close the window?', parent=self.root):
                return
        self.root.destroy()


def run_ui(cabinets, authorization_service, delivery=None, hms_status=None):
    root = tk.Tk()
    DispensingWindow(root, DispenseWorkflow(cabinets, authorization_service), delivery, hms_status)
    root.mainloop()
