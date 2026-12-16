import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InstructorsPage } from '../../src/pages/admin/InstructorsPage.jsx';
import { usersApi } from '../../src/api/users.api.js';

vi.mock('../../src/api/users.api.js', () => ({
  usersApi: {
    getAll: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    updateStatus: vi.fn(),
    resetPassword: vi.fn(),
  },
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <InstructorsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const sampleInstructors = [
  {
    id: 1,
    fullName: 'Carlos Mendoza',
    email: 'cmendoza@sena.edu.co',
    documentType: 'CC',
    document: '1010101010',
    phone: '3001112233',
    shift: 'MORNING',
    isActive: true,
  },
  {
    id: 2,
    fullName: 'Laura Torres',
    email: 'ltorres@misena.edu.co',
    documentType: 'CC',
    document: '2020202020',
    phone: '3114445566',
    shift: 'NIGHT',
    isActive: false,
  },
];

describe('InstructorsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usersApi.getAll.mockResolvedValue({
      data: {
        success: true,
        data: {
          data: sampleInstructors,
          meta: { page: 1, limit: 20, total: 2, totalPages: 1 },
        },
      },
    });
    usersApi.updateStatus.mockResolvedValue({ data: { success: true } });
    usersApi.resetPassword.mockResolvedValue({ data: { success: true } });
  });

  it('valida los campos obligatorios al crear y no muestra selector de rol', async () => {
    const user = userEvent.setup();
    renderPage();

    await screen.findByText('Carlos Mendoza');

    await user.click(screen.getByRole('button', { name: /Crear instructor/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/Rol/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Administrador/i)).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /Crear instructor/i }));

    expect(
      await within(dialog).findByText('El nombre completo debe tener al menos 3 caracteres')
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Correo electrónico inválido')).toBeInTheDocument();
    expect(
      within(dialog).getByText('La contraseña debe tener al menos 6 caracteres')
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('El documento debe tener al menos 5 caracteres')
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('El teléfono celular debe tener al menos 7 caracteres')
    ).toBeInTheDocument();
    expect(within(dialog).getByText('El turno es obligatorio')).toBeInTheDocument();
    expect(usersApi.create).not.toHaveBeenCalled();
  });

  it('permite desactivar un instructor activo y reactivar uno inactivo', async () => {
    const user = userEvent.setup();
    renderPage();

    const activeRow = (await screen.findByText('Carlos Mendoza')).closest('tr');
    await user.click(within(activeRow).getByRole('button', { name: 'Desactivar' }));

    await waitFor(() => {
      expect(usersApi.updateStatus).toHaveBeenCalledWith(1, false);
    });

    const inactiveRow = screen.getByText('Laura Torres').closest('tr');
    await user.click(within(inactiveRow).getByRole('button', { name: 'Reactivar' }));

    await waitFor(() => {
      expect(usersApi.updateStatus).toHaveBeenCalledWith(2, true);
    });
  });

  it('permite restablecer la contraseña de un instructor llamando al endpoint correspondiente', async () => {
    const user = userEvent.setup();
    renderPage();

    const row = (await screen.findByText('Carlos Mendoza')).closest('tr');
    await user.click(within(row).getByRole('button', { name: 'Restablecer contraseña' }));

    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText(/Nueva contraseña para Carlos Mendoza/i);
    await user.type(input, 'NuevaClave2026');
    await user.click(within(dialog).getByRole('button', { name: 'Restablecer' }));

    await waitFor(() => {
      expect(usersApi.resetPassword).toHaveBeenCalledWith(1, 'NuevaClave2026');
    });
  });
});
