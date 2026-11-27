export type View =
	| 'portaria'
	| 'manual'
	| 'van'
	| 'inspetora'
	| 'tv'
	| 'relatorio'
	| 'cadastro'
	| 'edicao';

export interface Student {
  id: string;
  name: string;
  grade: string;
  class: string;
  /** Nome do responsável (pode ser mãe, pai, avó, tio, tutor...). */
  parentName: string;
  /** Parentesco do responsável. Categoria "Responsáveis": a criança pode não ter pais. */
  parentRelation: string;
  /** Cartão RFID principal (obrigatório). */
  rfidCard: string;
  /** Segundo cartão RFID (opcional): o aluno tem no máximo 2 cartões. */
  rfidCard2?: string;
  /** Ids dos cartões no back-end (usados para trocar/remover na edição). */
  rfidCardId?: number;
  rfidCard2Id?: number;
  isVan: boolean;
  /** Id do motorista da van selecionado (VanDriver.id), quando isVan = true. */
  vanDriverId?: string;
  avatarColor: string;
  avatarInitials?: string;
  photo?: string;
  email?: string;
  cpf?: string;
  birthDate?: string;
  guardianPhone?: string;
  /** Palavra-chave de segurança combinada com o responsável no cadastro. */
  keyword?: string;
}

export interface VanDriver {
  id: string;
  name: string;
  plate: string;
  color: string;
  /** Telefone de contato do motorista (opcional). */
  phone?: string;
}

/** Parentescos da categoria "Responsáveis" (a criança pode não ter pais). */
export const PARENTESCOS_RESPONSAVEL: readonly string[] = [
  'Mãe',
  'Pai',
  'Avó',
  'Avô',
  'Tio(a)',
  'Irmão(ã) maior de idade',
  'Padrasto',
  'Madrasta',
  'Tutor(a) legal',
  'Responsável legal',
  'Outro',
];

/** Quantidade máxima de cartões RFID por aluno (somente o 1º é obrigatório). */
export const MAX_CARTOES_ALUNO = 2;

/** Forma de saída do aluno: com o motorista da van ou com um responsável. */
export type ExitMode = 'VAN' | 'RESPONSAVEL';

export interface ExitRecord {
  id: string;
  student: Student;
  exitAt: Date;
  /** Como o aluno saiu da escola. */
  mode: ExitMode;
  /** Nome do motorista ou do responsável que retirou o aluno. */
  releasedTo: string;
}

export interface QueueItem {
  id: string;
  student: Student;
  queuedAt: Date;
}

export interface VanCall {
  driver: VanDriver;
  calledAt: Date;
}