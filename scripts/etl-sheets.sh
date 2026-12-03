#!/bin/sh
# Dumps da folha em TSV (idempotente). Requer o `gog` autenticado.
# Uso: sh scripts/etl-sheets.sh
#
# Traz os VALORES e as FÓRMULAS: nas fórmulas está a decomposição
# energia + TAR dos tarifários em que o CEME publicava a energia à parte.
# A seguir: node scripts/etl-ceme.js (lê estes ficheiros por omissão).
# Os dumps ficam em backend/seed/, que está no .gitignore: são dados de
# terceiros e não entram no repositório. O seed (backend/src/db/seed-data.js) é
# escrito à mão a partir deles.
# Lê só CEME_SHEET_ID e CEME_CONTACTS_TAB do .env, como dados (sem o executar
# como shell); aspas à volta do valor são opcionais, e o que já estiver no
# ambiente tem prioridade.
env_val() {
  [ -f .env ] || return 0
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" .env | tail -n 1 |
    sed -e 's/^"\(.*\)"[[:space:]]*$/\1/' -e "s/^'\\(.*\\)'[[:space:]]*\$/\\1/"
}
CEME_SHEET_ID="${CEME_SHEET_ID:-$(env_val CEME_SHEET_ID)}"
CEME_CONTACTS_TAB="${CEME_CONTACTS_TAB:-$(env_val CEME_CONTACTS_TAB)}"
ID="${CEME_SHEET_ID:?Define CEME_SHEET_ID em .env ou no ambiente}"
CONTACTS_TAB="${CEME_CONTACTS_TAB:-Contactos CEME}"
mkdir -p backend/seed
gog sheets get "$ID" "'CEME'!A1:AJ101" --plain > backend/seed/ceme.tsv
gog sheets get "$ID" "'CEME'!A4:S101" --plain > backend/seed/ceme-valores.tsv
gog sheets get "$ID" "'CEME'!A4:S101" --render=FORMULA --plain > backend/seed/ceme-formulas.tsv
gog sheets get "$ID" "'TAR'!A1:G13" --plain > backend/seed/tar.tsv
gog sheets get "$ID" "'$CONTACTS_TAB'!A1:E37" --plain > backend/seed/contactos-ceme.tsv
gog sheets get "$ID" "'LuziGas'!A1:N8" --plain > backend/seed/luzigas-formula.tsv
wc -l backend/seed/*.tsv
