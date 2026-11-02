"""Tk operator window. Transaction decisions remain in DispenseWorkflow/services."""

import sqlite3
import tkinter as tk
from tkinter import messagebox, ttk

from .workflow import DispenseWorkflow


class DispensingWindow:
    def __init__(self, root, workflow, delivery=None):
        self.root, self.workflow, self.delivery = root, workflow, delivery
        root.title('ADC | Medication dispensing')
        root.geometry('1100x850')
        root.minsize(1100, 850)
        root.configure(bg='#edf2f7')
        style = ttk.Style(root)
        style.theme_use('clam')
        style.configure('.', font=('Segoe UI', 14), foreground='#102438', background='#edf2f7')
        style.configure('TButton', padding=(12, 6))
        style.configure('TLabelframe.Label', font=('Segoe UI', 16, 'bold'))
        style.configure('TEntry', fieldbackground='white', foreground='#102438')
        style.configure('TCombobox', fieldbackground='white', foreground='#102438')

        body = ttk.Frame(root, padding=12)
        body.pack(fill='both', expand=True)
        body.columnconfigure(0, weight=1)
        ttk.Label(body, text='Medication dispensing', font=('Segoe UI', 22, 'bold')).grid(sticky='w')
        ttk.Label(body, text='SIMULATED HARDWARE  •  Synthetic staff IDs and medication stock').grid(sticky='w', pady=(0, 4))
        self.status = tk.StringVar()
        ttk.Label(body, textvariable=self.status, font=('Segoe UI', 14, 'bold')).grid(sticky='w', pady=5)

        selection = self._panel(body, '1  Select medication and sign in', 3)
        self.choices = {
            f'{cab.dispensing.inventory.medication_name} — {key}': key
            for key, cab in workflow.cabinets.items()
        }
        self.medication = tk.StringVar(value=next(iter(self.choices)))
        self.selector = ttk.Combobox(selection, textvariable=self.medication,
                                     values=list(self.choices), state='readonly', width=30, font=('Segoe UI', 14))
        self.selector.grid(row=0, column=0, sticky='ew', padx=4, pady=6)
        self.selector.bind('<<ComboboxSelected>>', self._select)
        self.badge = tk.StringVar()
        self.badge_entry = ttk.Entry(selection, textvariable=self.badge, width=22, font=('Segoe UI', 14))
        self.badge_entry.grid(row=0, column=1, sticky='ew', padx=4)
        self.badge_entry.bind('<Return>', lambda event: self._login())
        self.login_button = self._button(selection, 'Sign in', self._login, 0, 2)
        self.logout_button = self._button(selection, 'Sign out', self._logout, 0, 3)
        ttk.Label(selection, text='Badge example: TEST-NURSE-001').grid(row=1, column=0, columnspan=4, sticky='w', padx=4)

        request = self._panel(body, '2  Request access', 4)
        self.stock = tk.StringVar()
        ttk.Label(request, textvariable=self.stock).grid(row=0, column=0, columnspan=4, sticky='w', padx=4)
        ttk.Label(request, text='Units requested').grid(row=1, column=0, sticky='w', padx=4)
        self.quantity = tk.StringVar(value='1')
        self.quantity_entry = ttk.Entry(request, textvariable=self.quantity, width=8, font=('Segoe UI', 14))
        self.quantity_entry.grid(row=1, column=1, sticky='ew', padx=4)
        self.begin_button = self._button(request, 'Request / unlock', self._begin, 1, 2)
        self.cancel_button = self._button(request, 'Cancel request', self._cancel, 1, 3)

        drawer = self._panel(body, '3  Handle the simulated drawer and confirm', 5)
        self.drawer_status = tk.StringVar()
        ttk.Label(drawer, textvariable=self.drawer_status).grid(row=0, column=0, columnspan=4, sticky='w', padx=4)
        self.open_button = self._button(drawer, 'Open drawer', self._open, 1, 0)
        self.close_button = self._button(drawer, 'Close / lock', self._close, 1, 1)
        ttk.Label(drawer, text='Units actually removed').grid(row=2, column=0, columnspan=2, sticky='w', padx=4)
        self.actual = tk.StringVar()
        self.actual_entry = ttk.Entry(drawer, textvariable=self.actual, width=8, font=('Segoe UI', 14))
        self.actual_entry.grid(row=2, column=2, sticky='ew', padx=4)
        self.confirm_button = self._button(drawer, 'Confirm removal', self._confirm, 2, 3)
        ttk.Label(drawer, text='Open → remove the requested units → close → enter the actual count → confirm.').grid(
            row=3, column=0, columnspan=4, sticky='w', padx=4, pady=4)

        result = self._panel(body, '4  Result', 6)
        self.receipt = tk.StringVar(value='No completed dispense in this session.')
        ttk.Label(result, textvariable=self.receipt, wraplength=1000, justify='left').grid(sticky='w', padx=4)
        self.message = tk.StringVar(value='Select medication, enter a synthetic badge ID, then sign in.')
        self.message_label = tk.Label(body, textvariable=self.message, bg='#edf2f7', fg='#102438',
                                     font=('Segoe UI', 14, 'bold'), wraplength=1020, justify='left', anchor='w')
        self.message_label.grid(row=7, sticky='ew', pady=8)
        self.connection = tk.StringVar()
        ttk.Label(body, textvariable=self.connection).grid(row=8, sticky='w')
        root.protocol('WM_DELETE_WINDOW', self._quit)
        self.badge_entry.focus_set()
        self._tick()

    @staticmethod
    def _panel(body, title, row):
        panel = ttk.LabelFrame(body, text=title, padding=5)
        panel.grid(row=row, sticky='ew', pady=3)
        for column in range(4):
            panel.columnconfigure(column, weight=1)
        return panel

    @staticmethod
    def _button(parent, text, action, row, column):
        button = ttk.Button(parent, text=text, command=action)
        parent.rowconfigure(row, minsize=54)
        button.grid(row=row, column=column, sticky='nsew', padx=4, pady=2)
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

    def _select(self, event=None):
        self._action(lambda: self.workflow.select(self.choices[self.medication.get()]),
                     'Medication selected. Sign in to request access.')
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
            self.status.set('FAULT | Records unavailable')
            self._message(str(exc), error=True)
            for widget in (self.begin_button, self.open_button, self.confirm_button, self.login_button):
                self._enable(widget, False)
            return
        request = data['request']
        active = request is not None and request['status'] == 'ACTIVE'
        signed_in = data['user_id'] is not None
        normal = data['mode'] == 'NORMAL'
        opened, locked = data['drawer']['open'], data['drawer']['locked']
        actor = data['user_id'] or 'Signed out'
        self.status.set(f"{data['cabinet_id']}  |  {data['mode']}  |  {actor}")
        self.stock.set(f"{data['medication']}  |  Recorded stock: {data['stock']} units  |  Request limit: {data['limit']} units")
        position = 'UNKNOWN' if opened is None else ('OPEN' if opened else 'CLOSED')
        lock = 'UNKNOWN' if locked is None else ('LOCKED' if locked else 'UNLOCKED')
        progress = f"{request['status']} — requested {request['requested_quantity']} units" if request else 'No current request'
        self.drawer_status.set(f'{position} / {lock}  |  {progress}')
        self.selector.configure(state='disabled' if signed_in or active else 'readonly')
        self._enable(self.badge_entry, not signed_in)
        self._enable(self.login_button, not signed_in)
        self._enable(self.logout_button, signed_in and not active)
        self._enable(self.quantity_entry, signed_in and not active and normal)
        self._enable(self.begin_button, signed_in and not active and normal)
        self._enable(self.cancel_button, active)
        self._enable(self.open_button, signed_in and active and normal and opened is False and locked is False)
        self._enable(self.close_button, opened is not False)
        self._enable(self.actual_entry, signed_in and active and normal)
        self._enable(self.confirm_button, signed_in and active and normal and opened is False and locked is True)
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
        self.connection.set('HMS: ' + ('online' if self.delivery and self.delivery.online else 'offline — records retained locally'))

    def _tick(self):
        try:
            self.workflow.poll()
            self._refresh()
        except (ValueError, RuntimeError, sqlite3.Error, OSError) as exc:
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


def run_ui(cabinets, authorization_service, delivery=None):
    root = tk.Tk()
    DispensingWindow(root, DispenseWorkflow(cabinets, authorization_service), delivery)
    root.mainloop()
