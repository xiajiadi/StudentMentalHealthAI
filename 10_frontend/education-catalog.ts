import { existsSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

const exportedCatalog = new URL('./src/services/student-education-articles.json', import.meta.url)
const systemCatalog = new URL(
  '../09_backend/src/smhai_backend/domains/student_education_articles.json',
  import.meta.url,
)

export const educationArticles = fileURLToPath(existsSync(exportedCatalog) ? exportedCatalog : systemCatalog)
