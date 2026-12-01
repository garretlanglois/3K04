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


class DispensingWindow:
    def __init__(self, root, workflow, delivery=None, hms_status=None):
        self.root, self.workflow, self.delivery = root, workflow, delivery
        self.hms_status = hms_status or {}
        root.title('ADC | Medication dispensing')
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
        ttk.Label(heading, text='Medication dispensing', font=('Segoe UI', 17, 'bold')).pack(side='left')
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

        selection = self._panel(body, '1  Select cabinet, medication and sign in', 3)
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
        ttk.Label(selection, text='Badge: TEST-NURSE-001 | Changing ADC signs you out.').grid(
            row=0, column=2, columnspan=2, sticky='w', padx=4)

        request = self._panel(body, '2  Request access', 4)
        self.stock = tk.StringVar()
        ttk.Label(request, textvariable=self.stock).grid(row=0, column=0, columnspan=4, sticky='w', padx=4)
        ttk.Label(request, text='Units requested').grid(row=1, column=0, sticky='w', padx=4)
        self.quantity = tk.StringVar(value='1')
        self.quantity_entry = ttk.Entry(request, textvariable=self.quantity, width=8, font=body_font)
        self.quantity_entry.grid(row=1, column=1, sticky='ew', padx=4)
        self.begin_button = self._button(request, 'Request / unlock', self._begin, 1, 2)
        self.cancel_button = self._button(request, 'Cancel request', self._cancel, 1, 3)

        drawer = self._panel(body, '3  Handle the simulated drawer and confirm', 5)
        self.drawer_status = tk.StringVar()
        ttk.Label(drawer, textvariable=self.drawer_status).grid(row=0, column=0, columnspan=4, sticky='w', padx=4)
        self.open_button = self._button(drawer, 'Open drawer', self._open, 1, 0)
        self.close_button = self._button(drawer, 'Close / lock', self._close, 1, 1)
        ttk.Label(drawer, text='Units actually removed').grid(row=2, column=0, sticky='w', padx=4)
        self.actual = tk.StringVar()
        self.actual_entry = ttk.Entry(drawer, textvariable=self.actual, width=8, font=body_font)
        self.actual_entry.grid(row=2, column=1, sticky='ew', padx=4)
        ttk.Label(drawer, text='A sensor would verify this count on a physical cabinet.',
                  wraplength=260).grid(row=2, column=2, sticky='w', padx=4)
        self.confirm_button = self._button(drawer, 'Confirm removal', self._confirm, 2, 3)
        ttk.Label(drawer, text='Open → remove units → close → enter actual count → confirm.',
                  wraplength=350).grid(row=1, column=2, columnspan=2, sticky='w', padx=4)

        result = self._panel(body, '4  Result', 6)
        self.receipt = tk.StringVar(value='No completed dispense in this session.')
        ttk.Label(result, textvariable=self.receipt, wraplength=870, justify='left').grid(sticky='w', padx=4)
        self.message = tk.StringVar(value='Select an ADC and medication, enter a synthetic badge ID, then sign in.')
        self.message_label = tk.Label(body, textvariable=self.message, bg='#edf2f7', fg='#102438',
                                     font=bold_font, wraplength=880, justify='left', anchor='w', pady=0)
        self.message_label.grid(row=7, sticky='ew', pady=1)
        root.protocol('WM_DELETE_WINDOW', self._quit)
        self.badge_entry.focus_set()
        self._tick()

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
        parent.rowconfigure(row, minsize=48)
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
                     'Cabinet selected. Sign in to dispense from this ADC.')
        self.quantity.set('1')
        self.actual.set('')
        self.badge.set('')

    def _select(self, event=None):
        self._action(lambda: self.workflow.select_medication(self.choices[self.medication.get()]),
                     'Medication selected.')
        self.quantity.set('1')
        self.actual.set('')

    def _login(self):
        self._action(lambda: self.workflow.login(self.badge.get()), 'Signed in. Enter the number of units requested.')
        self.badge.set('')

    def _logout(self):
        self._action(self.workflow.logout, 'Signed out.')
        self.actual.set('')

    def _begin(self):
        self.actual.set('')
        self._action(lambda: self.workflow.begin(self.quantity.get()),
                     'Access requested. Check drawer feedback, then open the simulated drawer.')

    def _open(self):
        self._action(self.workflow.open_drawer, 'Drawer open. Remove the requested units, then close the drawer.')

    def _close(self):
        self._action(self.workflow.close_drawer, 'Drawer closed. Enter the actual units removed, then confirm.')

    def _confirm(self):
        self._action(lambda: self.workflow.confirm(self.actual.get()), 'Dispense completed and saved locally.')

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
            for widget in (self.begin_button, self.open_button, self.confirm_button, self.login_button):
                self._enable(widget, False)
            return
        self._refresh_alerts()
        self._sync_selection()
        request = data['request']
        active = request is not None and request.status == 'ACTIVE'
        signed_in = data['user_id'] is not None
        normal = data['mode'] == 'NORMAL'
        can_request = signed_in and normal and not active and data['medication_id'] is not None
        can_handle = (signed_in and normal and active and data['medication_id'] in self.choices.values()
                      and request.requested_quantity <= data['limit'])
        opened, locked = data['drawer']['open'], data['drawer']['locked']
        actor = data['user_id'] or 'Signed out'
        self.status.set(f"{data['cabinet_id']}  |  {data['mode']}  |  {actor}")
        stock = (f"{data['medication']}  |  Recorded stock: {data['stock']} units  |  Request limit: {data['limit']} units"
                 if data['medication_id'] else 'No medications configured for this cabinet')
        if data['par_min'] is not None and data['stock'] <= data['par_min']:
            stock += f"  |  Low stock (minimum {data['par_min']})"
        self.stock.set(stock)
        position = 'UNKNOWN' if opened is None else ('OPEN' if opened else 'CLOSED')
        lock = 'UNKNOWN' if locked is None else ('LOCKED' if locked else 'UNLOCKED')
        progress = f"{request.status} — requested {request.requested_quantity} units" if request else 'No current request'
        self.drawer_status.set(f'{position} / {lock}  |  {progress}')
        self.selector.configure(state='disabled' if active else 'readonly')
        self.cabinet_selector.configure(state='disabled' if active else 'readonly')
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
        result = data['result']
        if result:
            self.receipt.set(f'COMPLETED: {result.quantity} units of {data["medication"]} removed. '
                             f'Stock: {result.quantity_before} → {result.quantity_after}\n'
                             f'Operator: {result.user_id}  |  Transaction: {result.transaction_id}')
        elif data['unresolved']:
            self.receipt.set('UNRESOLVED: stock has not been updated. Close the drawer; authorized reconciliation is required.')
        else:
            self.receipt.set('Stock updates only after drawer access, closure/locking and matching quantity confirmation.')
        if data['faults']:
            self._message('Cabinet blocked: ' + ', '.join(data['faults']) + '. Close any open drawer.', error=True)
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
