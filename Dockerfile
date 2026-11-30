# Χρησιμοποιούμε τον Nginx για να σερβίρουμε τα στατικά αρχεία
FROM nginx:alpine

# Αντιγράφουμε τα αρχεία του frontend στον φάκελο του Nginx
COPY . /usr/share/nginx/html

# Εκθέτουμε την πόρτα 80
EXPOSE 80