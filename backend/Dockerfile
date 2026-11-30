# Χρησιμοποιούμε Node.js
FROM node:18-alpine

# Ορίζουμε τον φάκελο εργασίας μέσα στο container
WORKDIR /app

# Αντιγράφουμε το package.json και εγκαθιστούμε τα dependencies
COPY package*.json ./
RUN npm install

# Αντιγράφουμε τον υπόλοιπο κώδικα
COPY . .

# Εκθέτουμε την πόρτα 3000
EXPOSE 3000

# Εκκινούμε τον server
CMD ["node", "server.js"]